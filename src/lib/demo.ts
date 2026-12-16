import { and, eq, lt, sql } from "drizzle-orm";
import type { Server } from "socket.io";
import { db } from "../db/client.js";
import { events, giftSends, liveMessages, lives, stories, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { scorePkGift } from "../routes/pk.js";
import { GIFTS, isPremiumGift } from "./gifts.js";
import { demoGames } from "../routes/games.js";

/** Sample viewers send the animated gifts, never Premium-only ones. */
const BIG = GIFTS.slice(4).filter((g) => !isPremiumGift(g));
import { peopleByIds } from "./views.js";

// Keeps the sample content alive in test builds: seeded stories and events roll forward
// instead of expiring, and seeded lives get a trickle of chat and small gifts from
// sample people while someone is watching.

const CHAT = [
  "this is too good", "do the slow one next", "watching from Kigali", "who else is here from Cape Coast",
  "the vibes tonight", "shout out to Abeokuta", "first time here, love it", "hahaha stop", "🔥🔥🔥",
  "greetings from Nairobi", "you're so funny 😂", "play it again!", "Lagos in the building", "can I join the stage?",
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

export function startDemo(io: Server) {
  const guard = (name: string, task: () => Promise<void>) => () =>
    void task().catch((err) => logger.warn({ err }, `demo ${name} failed`));
  void guard("refresh", refresh)();
  const a = setInterval(guard("refresh", refresh), 10 * 60_000);
  const b = setInterval(guard("chatter", () => chatter(io as Server)), 3_500);
  void guard("games", demoGames)();
  const c = setInterval(guard("games", demoGames), 2 * 60_000);
  a.unref();
  b.unref();
  c.unref();
  return () => {
    clearInterval(a);
    clearInterval(b);
    clearInterval(c);
  };
}
