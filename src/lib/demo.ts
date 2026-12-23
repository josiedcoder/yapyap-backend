import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Server } from "socket.io";
import { db } from "../db/client.js";
import { events, gameMatches, gamePlayers, giftSends, liveMessages, liveStage, lives, stories, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { scorePkGift } from "../routes/pk.js";
import { GIFTS, isPremiumGift } from "./gifts.js";
import { demoGames } from "../routes/games.js";
import { start, type MatchGame } from "./matches.js";

/** Sample viewers send the animated gifts, never Premium-only ones. */
const BIG = GIFTS.slice(4).filter((g) => !isPremiumGift(g));
import { peopleByIds } from "./views.js";
import { isLeader } from "./leader.js";

// Keeps the sample content alive in test builds: seeded stories and events roll forward
// instead of expiring, and seeded lives get a trickle of chat and small gifts from
// sample people while someone is watching.

const CHAT = [
  "this is too good", "do the slow one next", "watching from Kigali", "watching from Mumbai 🇮🇳",
  "the vibes tonight", "hola desde Bogotá!", "first time here, love it", "hahaha stop", "🔥🔥🔥",
  "greetings from Seoul", "you're so funny 😂", "play it again!", "Lagos in the building", "can I join the stage?",
  "London in the building", "olá from São Paulo", "greetings from Nairobi", "who else is here from Manila?",
];

async function refresh() {
  const demoIds = sql`(select id from ${users} where ${users.demo})`;
  await db
    .update(stories)
    .set({ createdAt: sql`${stories.createdAt} + interval '24 hours'`, expiresAt: sql`${stories.expiresAt} + interval '24 hours'` })
    .where(and(sql`${stories.userId} in ${demoIds}`, lt(stories.expiresAt, sql`now() + interval '1 hour'`)));
  await db
    .update(events)
    .set({ startsAt: sql`${events.startsAt} + interval '14 days'` })
    .where(and(sql`${events.hostId} in ${demoIds}`, lt(events.startsAt, sql`now()`)));
  await db
    .update(lives)
    .set({ startedAt: sql`now() - (random() * 80 + 5) * interval '1 minute'` })
    .where(and(eq(lives.demo, true), lt(lives.startedAt, sql`now() - interval '3 hours'`)));
  await db.delete(liveMessages).where(and(sql`${liveMessages.liveId} in (select id from ${lives} where ${lives.demo})`, lt(liveMessages.createdAt, sql`now() - interval '3 hours'`)));
}

async function chatter(io: Server) {
  const demoLives = await db.select().from(lives).where(and(eq(lives.demo, true), eq(lives.status, "live")));
  const watched: typeof demoLives = [];
  for (const live of demoLives) if ((await io.in(rooms.live(live.id)).fetchSockets()).length) watched.push(live);
  if (!watched.length) return;
  const live = watched[Math.floor(Math.random() * watched.length)]!;
  const crowd = await db.select({ id: users.id }).from(users).where(and(eq(users.demo, true), sql`${users.id} <> ${live.hostId}`));
  const who = crowd[Math.floor(Math.random() * crowd.length)]?.id;
  if (!who) return;
  const user = (await peopleByIds([who])).get(who) ?? null;
  const roll = Math.random();
  if (roll < 0.12) {
    // Now and then a big animated gift, so demo lives show them off.
    const big = Math.random() < 0.15;
    const gift = big ? BIG[Math.floor(Math.random() * BIG.length)]! : GIFTS[Math.floor(Math.random() * 4)]!;
    const count = gift.coins >= 50 ? 1 : [1, 3, 5, 10][Math.floor(Math.random() * 4)]!;
    const coins = gift.coins * count;
    await db.insert(giftSends).values({ fromId: who, toId: live.hostId, liveId: live.id, giftId: gift.id, count, coins });
    const [updated] = await db.update(lives).set({ stars: sql`${lives.stars} + ${coins}` }).where(eq(lives.id, live.id)).returning({ stars: lives.stars });
    await db.update(users).set({ starsTotal: sql`${users.starsTotal} + ${coins}` }).where(eq(users.id, live.hostId));
    const text = `sent ${count > 1 ? `${count} ` : "a "}${gift.name}${count > 1 ? "s" : ""}`;
    await db.insert(liveMessages).values({ liveId: live.id, userId: who, kind: "gift", text });
    const [host] = await db.select({ name: users.name }).from(users).where(eq(users.id, live.hostId));
    publish(rooms.live(live.id), "live:gift", { liveId: live.id, from: user, to: { id: live.hostId, name: host?.name }, gift, count, coins, liveStars: updated?.stars ?? 0 });
    // In a PK battle it counts for the host's side, like any gift.
    await scorePkGift(live.id, live.hostId, coins);
  } else if (roll < 0.25) {
    const [m] = await db.insert(liveMessages).values({ liveId: live.id, userId: who, kind: "join", text: "joined" }).returning();
    publish(rooms.live(live.id), "live:message", { liveId: live.id, id: m!.id, kind: "join", text: "joined", user });
  } else {
    const text = CHAT[Math.floor(Math.random() * CHAT.length)]!;
    const [m] = await db.insert(liveMessages).values({ liveId: live.id, userId: who, kind: "chat", text }).returning();
    publish(rooms.live(live.id), "live:message", { liveId: live.id, id: m!.id, kind: "chat", text, user });
  }
}

/* ---------- sample games in lives ---------- */

/** Two sample lives always have a game on: Ludo with four players, Whot with three. */
const LIVE_GAMES: { game: MatchGame; players: number; title: string }[] = [
  { game: "ludo", players: 4, title: "Ludo night 🎲" },
  { game: "whot", players: 3, title: "Whot table · who checks up first?" },
];

async function liveGames() {
  const demoLives = await db.select().from(lives).where(and(eq(lives.demo, true), eq(lives.status, "live"))).orderBy(desc(lives.viewers));
  if (demoLives.length < LIVE_GAMES.length) return;
  const ids = demoLives.map((l) => l.id);
  const past = await db.select().from(gameMatches).where(inArray(gameMatches.liveId, ids)).orderBy(desc(gameMatches.createdAt));
  // Keep the same lives once picked; group lives first the first time.
  const picked: (typeof demoLives)[number][] = [];
  for (const g of LIVE_GAMES) {
    const before = past.find((m) => m.game === g.game && !picked.some((p) => p.id === m.liveId));
    const live = (before && demoLives.find((l) => l.id === before.liveId)) ?? [...demoLives].sort((a, b) => Number(b.kind === "group") - Number(a.kind === "group")).find((l) => !picked.includes(l) && !past.some((m) => m.liveId === l.id));
    if (!live) return;
    picked.push(live);
  }
  const busy = new Set(
    (await db.select({ userId: gamePlayers.userId }).from(gamePlayers).innerJoin(gameMatches, eq(gameMatches.id, gamePlayers.matchId)).where(and(inArray(gameMatches.liveId, ids), inArray(gameMatches.status, ["waiting", "playing"])))).map((r) => r.userId),
  );
  for (const [i, g] of LIVE_GAMES.entries()) {
    const live = picked[i]!;
    const last = past.find((m) => m.liveId === live.id);
    // A game on, or one that just finished (its result shows for a bit): leave it.
    if (last && (last.status === "playing" || last.status === "waiting" || (last.status === "done" && last.endedAt && last.endedAt > new Date(Date.now() - 20_000)))) continue;
    const crowd = await db.select({ id: users.id }).from(users).where(and(eq(users.demo, true), sql`${users.id} <> ${live.hostId}`));
    const free = crowd.map((c) => c.id).filter((id) => !busy.has(id)).sort(() => Math.random() - 0.5).slice(0, g.players - 1);
    if (free.length < g.players - 1) continue;
    free.forEach((id) => busy.add(id));
    const match = await db.transaction(async (tx) => {
      await tx.update(lives).set({ category: "Games", title: g.title }).where(eq(lives.id, live.id));
      const [m] = await tx.insert(gameMatches).values({ game: g.game, hostId: live.hostId, liveId: live.id }).returning();
      await tx.insert(gamePlayers).values([live.hostId, ...free].map((userId, k) => ({ matchId: m!.id, userId, status: "joined" as const, answeredAt: new Date(Date.now() + k) })));
      // The players sit on the stage, so gifts can go to them too.
      await tx.delete(liveStage).where(eq(liveStage.liveId, live.id));
      await tx.insert(liveStage).values(free.map((userId) => ({ liveId: live.id, userId, status: "on" as const })));
      return m!;
    });
    const started = (await start(match.id)) ?? match;
    // The sample host doesn't need 30 seconds for the first turn either.
    await db.update(gameMatches).set({ turnDeadline: new Date(Date.now() + 2_000) }).where(and(eq(gameMatches.id, started.id), eq(gameMatches.status, "playing")));
    publish(rooms.live(live.id), "live:game", { liveId: live.id, id: started.id, game: started.game, status: started.status });
  }
}

export function startDemo(io: Server) {
  // Each job runs on one server only (they'd double the sample chat and games otherwise).
  const every: Record<string, number> = { refresh: 10 * 60_000, chatter: 3_500, games: 2 * 60_000, "live games": 10_000 };
  const guard = (name: string, task: () => Promise<void>) => () =>
    void isLeader(`demo-${name}`, every[name] ?? 10_000)
      .then((lead) => (lead ? task() : undefined))
      .catch((err) => logger.warn({ err }, `demo ${name} failed`));
  void guard("refresh", refresh)();
  const a = setInterval(guard("refresh", refresh), 10 * 60_000);
  const b = setInterval(guard("chatter", () => chatter(io as Server)), 3_500);
  void guard("games", demoGames)();
  const c = setInterval(guard("games", demoGames), 2 * 60_000);
  void guard("live games", liveGames)();
  const d = setInterval(guard("live games", liveGames), 10_000);
  for (const t of [a, b, c, d]) t.unref();
  return () => {
    for (const t of [a, b, c, d]) clearInterval(t);
  };
}
