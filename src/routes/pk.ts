import { and, desc, eq, gte, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { bumpTask } from "../lib/tasks.js";
import { Router } from "express";
import type { Server } from "socket.io";
import { z } from "zod";
import { db } from "../db/client.js";
import { giftSends, lives, pkBattles, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { GIFTS } from "../lib/gifts.js";
import { parseId } from "../lib/params.js";
import { peopleByIds, type Person } from "../lib/views.js";
import { logger } from "../logger.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { publish, rooms } from "../realtime/publish.js";
import { mediaUrl } from "../storage.js";
import { isLeader } from "../lib/leader.js";

// PK battles. Two hosts who are live face off for five minutes; gifts sent in either live
// count for that side. Each audience stays in its own live and sees both hosts side by
// side. Then a minute for the loser's punishment, and they can go again. A pair of sample
// lives keeps a battle going at all times, so there's always one to watch.

type Battle = typeof pkBattles.$inferSelect;
type LiveRow = typeof lives.$inferSelect;

export const PK_ROUND_SECONDS = 300;
export const PK_PUNISH_SECONDS = 60;
const INVITE_SECONDS = 30;
/** After this long waiting for a random match, test builds pair you with a sample live. */
const RANDOM_FALLBACK_SECONDS = 12;
const OPEN = ["invited", "active", "punishment"];

type Side = {
  live: { id: string; title: string | null; host: Person; video: string | null; poster: string | null; image: string | null; demo: boolean };
  score: number;
  /** The three biggest gifters for this side in this battle. */
  fans: { person: Person; coins: number }[];
  streak: number;
  wins: number;
};

export type PkView = {
  id: string;
  status: "invited" | "active" | "punishment" | "ended" | "declined" | "cancelled";
  a: Side;
  b: Side;
  startedAt: string | null;
  endsAt: string | null;
  punishUntil: string | null;
  winner: "a" | "b" | "draw" | null;
  demo: boolean;
  /** Server time, so phones with a wrong clock still count down right. */
  now: string;
};

async function fansOf(b: Battle, liveId: string, hostId: string) {
  if (!b.startedAt) return [];
  const rows = await db
    .select({ id: giftSends.fromId, coins: sql<number>`sum(${giftSends.coins})::int` })
    .from(giftSends)
    .where(and(eq(giftSends.liveId, liveId), eq(giftSends.toId, hostId), gte(giftSends.createdAt, b.startedAt), b.endsAt ? lt(giftSends.createdAt, b.endsAt) : undefined))
    .groupBy(giftSends.fromId)
    .orderBy(desc(sql`sum(${giftSends.coins})`))
    .limit(3);
  const people = await peopleByIds(rows.map((r) => r.id));
  return rows.filter((r) => people.has(r.id)).map((r) => ({ person: people.get(r.id)!, coins: r.coins }));
}

export async function pkView(b: Battle): Promise<PkView> {
  const liveRows = await db.select().from(lives).where(inArray(lives.id, [b.liveA, b.liveB]));
  const hosts = await db.select({ id: users.id, wins: users.pkWins, streak: users.pkStreak }).from(users).where(inArray(users.id, [b.hostA, b.hostB]));
  const people = await peopleByIds([b.hostA, b.hostB]);
  const side = async (liveId: string, hostId: string, score: number): Promise<Side> => {
    const l = liveRows.find((r) => r.id === liveId);
    const host = people.get(hostId)!;
    const h = hosts.find((x) => x.id === hostId);
    return {
      live: {
        id: liveId,
        title: l?.title ?? null,
        host,
        video: mediaUrl(l?.demoVideo),
        poster: mediaUrl(l?.demoPoster),
        image: mediaUrl(l?.cover) ?? host?.photo ?? null,
        demo: !!l?.demo,
      },
      score,
      fans: await fansOf(b, liveId, hostId),
      streak: h?.streak ?? 0,
      wins: h?.wins ?? 0,
    };
  };
  return {
    id: b.id,
    status: b.status as PkView["status"],
    a: await side(b.liveA, b.hostA, b.scoreA),
    b: await side(b.liveB, b.hostB, b.scoreB),
    startedAt: b.startedAt?.toISOString() ?? null,
    endsAt: b.endsAt?.toISOString() ?? null,
    punishUntil: b.punishUntil?.toISOString() ?? null,
    winner: (b.winner as PkView["winner"]) ?? null,
    demo: b.demo,
    now: new Date().toISOString(),
  };
}

/** Tells both lives (and both hosts) how the battle stands. */
async function announce(b: Battle) {
  const view = await pkView(b);
  publish(rooms.live(b.liveA), "pk:update", view);
  publish(rooms.live(b.liveB), "pk:update", view);
  publish(rooms.user(b.hostA), "pk:update", view);
  publish(rooms.user(b.hostB), "pk:update", view);
  return view;
}

/** The battle a live is in right now, if any. */
export async function openBattleFor(liveId: string) {
  const [b] = await db
    .select()
    .from(pkBattles)
    .where(and(or(eq(pkBattles.liveA, liveId), eq(pkBattles.liveB, liveId)), inArray(pkBattles.status, OPEN)))
    .orderBy(desc(pkBattles.createdAt))
    .limit(1);
  return b ?? null;
}

/** Which of these lives are in a battle (or its punishment minute) now, for the PK tag on tiles. */
export async function livesInPk(ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db
    .select({ a: pkBattles.liveA, b: pkBattles.liveB })
    .from(pkBattles)
    .where(and(inArray(pkBattles.status, ["active", "punishment"]), or(inArray(pkBattles.liveA, ids), inArray(pkBattles.liveB, ids))));
  return new Set(rows.flatMap((r) => [r.a, r.b]));
}

/** A gift landed on a live's host: if they're in a battle, it counts for their side. */
export async function scorePkGift(liveId: string, toId: string, coins: number) {
  const b = await openBattleFor(liveId);
  if (!b || b.status !== "active" || (b.endsAt && b.endsAt < new Date())) return;
  const side = b.liveA === liveId && b.hostA === toId ? "a" : b.liveB === liveId && b.hostB === toId ? "b" : null;
  if (!side) return;
  const [updated] = await db
    .update(pkBattles)
    .set(side === "a" ? { scoreA: sql`${pkBattles.scoreA} + ${coins}` } : { scoreB: sql`${pkBattles.scoreB} + ${coins}` })
    .where(and(eq(pkBattles.id, b.id), eq(pkBattles.status, "active")))
    .returning();
  if (updated) await announce(updated);
}

async function start(id: string) {
  const [b] = await db
    .update(pkBattles)
    .set({ status: "active", startedAt: sql`now()`, endsAt: sql`now() + make_interval(secs => ${PK_ROUND_SECONDS})`, scoreA: 0, scoreB: 0, winner: null, punishUntil: null })
    .where(eq(pkBattles.id, id))
    .returning();
  if (b) {
    bumpTask([b.hostA, b.hostB], "pk");
    await db.update(lives).set({ pkWaitingSince: null }).where(inArray(lives.id, [b.liveA, b.liveB]));
    await announce(b);
  }
  return b;
}

async function create(a: LiveRow, b: LiveRow, status: "invited" | "active", demo = false): Promise<Battle> {
  const [row] = await db.insert(pkBattles).values({ liveA: a.id, liveB: b.id, hostA: a.hostId, hostB: b.hostId, status, demo }).returning();
  if (status === "active") return (await start(row!.id)) ?? row!;
  await announce(row!);
  return row!;
}

/** Time's up: decide the winner, update records, start the punishment minute. */
async function finish(b: Battle) {
  const winner = b.scoreA === b.scoreB ? "draw" : b.scoreA > b.scoreB ? "a" : "b";
  const [done] = await db
    .update(pkBattles)
    .set({ status: "punishment", winner, punishUntil: sql`now() + make_interval(secs => ${PK_PUNISH_SECONDS})` })
    .where(and(eq(pkBattles.id, b.id), eq(pkBattles.status, "active")))
    .returning();
  if (!done) return;
  if (winner !== "draw") {
    const [w, l] = winner === "a" ? [b.hostA, b.hostB] : [b.hostB, b.hostA];
    await db.update(users).set({ pkWins: sql`${users.pkWins} + 1`, pkStreak: sql`${users.pkStreak} + 1` }).where(eq(users.id, w));
    await db.update(users).set({ pkStreak: 0 }).where(eq(users.id, l));
  }
  await announce(done);
}

/** A live ended or its host left: the other side wins any battle in progress. */
export async function endPkFor(liveId: string) {
  const b = await openBattleFor(liveId);
  if (!b) return;
  if (b.status === "active") {
    const winner = b.liveA === liveId ? "b" : "a";
    await db.update(pkBattles).set({ scoreA: winner === "a" ? Math.max(b.scoreA, b.scoreB + 1) : b.scoreA, scoreB: winner === "b" ? Math.max(b.scoreB, b.scoreA + 1) : b.scoreB }).where(eq(pkBattles.id, b.id));
    const [fresh] = await db.select().from(pkBattles).where(eq(pkBattles.id, b.id));
    if (fresh) await finish(fresh);
  }
  const [ended] = await db.update(pkBattles).set({ status: b.status === "invited" ? "cancelled" : "ended" }).where(eq(pkBattles.id, b.id)).returning();
  if (ended) await announce(ended);
}

/* ---------- sample battles ---------- */

const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;

/** Sample gifts for the sample side(s) of a battle, so scores move and there are top fans. Only while someone watches. */
async function demoGifts(io: Server, b: Battle) {
  const watched = await Promise.all([b.liveA, b.liveB].map(async (id) => (await io.in(rooms.live(id)).fetchSockets()).length > 0));
  if (!watched.some(Boolean)) return;
  const sides = [
    { live: b.liveA, host: b.hostA, demo: false },
    { live: b.liveB, host: b.hostB, demo: false },
  ];
  const demoLives = await db.select({ id: lives.id }).from(lives).where(and(inArray(lives.id, [b.liveA, b.liveB]), eq(lives.demo, true)));
  for (const s of sides) s.demo = demoLives.some((l) => l.id === s.live);
  for (const s of sides.filter((x) => x.demo)) {
    if (Math.random() > 0.3) continue;
    const crowd = await db.select({ id: users.id }).from(users).where(and(eq(users.demo, true), ne(users.id, s.host))).limit(40);
    if (!crowd.length) continue;
    const big = Math.random() < 0.08;
    const gift = big ? pick(GIFTS.slice(4, 7)) : pick(GIFTS.slice(0, 4));
    const count = gift.coins >= 50 ? 1 : pick([1, 3, 5, 10]);
    const coins = gift.coins * count;
    const from = pick(crowd).id;
    await db.insert(giftSends).values({ fromId: from, toId: s.host, liveId: s.live, giftId: gift.id, count, coins });
    await db.update(lives).set({ stars: sql`${lives.stars} + ${coins}` }).where(eq(lives.id, s.live));
    const person = (await peopleByIds([from])).get(from) ?? null;
    const [host] = await db.select({ name: users.name }).from(users).where(eq(users.id, s.host));
    const [live] = await db.select({ stars: lives.stars }).from(lives).where(eq(lives.id, s.live));
    publish(rooms.live(s.live), "live:gift", { liveId: s.live, from: person, to: { id: s.host, name: host?.name }, gift, count, coins, liveStars: live?.stars ?? 0 });
    await scorePkGift(s.live, s.host, coins);
  }
}

/** Keeps one sample battle going: a new round a few seconds after the last one ends. */
async function keepDemoBattle() {
  const [running] = await db.select({ id: pkBattles.id }).from(pkBattles).where(and(eq(pkBattles.demo, true), inArray(pkBattles.status, OPEN))).limit(1);
  if (running) return;
  const [last] = await db.select().from(pkBattles).where(eq(pkBattles.demo, true)).orderBy(desc(pkBattles.createdAt)).limit(1);
  if (last?.punishUntil && last.punishUntil > new Date(Date.now() - 8000)) return;
  const busy = db.select({ id: sql`unnest(array[${pkBattles.liveA}, ${pkBattles.liveB}])` }).from(pkBattles).where(inArray(pkBattles.status, OPEN));
  const solo = await db
    .select()
    .from(lives)
    .where(and(eq(lives.demo, true), eq(lives.status, "live"), eq(lives.kind, "solo"), sql`${lives.id} not in ${busy}`))
    .orderBy(desc(lives.viewers))
    .limit(6);
  if (solo.length < 2) return;
  // The same two again (a rematch) if they're both still free, else the two biggest.
  const again = last ? [solo.find((l) => l.id === last.liveA), solo.find((l) => l.id === last.liveB)] : [];
  const [a, b] = again[0] && again[1] ? (again as [LiveRow, LiveRow]) : [solo[0]!, solo[1]!];
  await create(a, b, "active", true);
}

/* ---------- the clock ---------- */

export function startPkTicker(io: Server) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    (async () => {
      if (!(await isLeader("pk", 2_000))) return;
      const due = await db.select().from(pkBattles).where(and(eq(pkBattles.status, "active"), lt(pkBattles.endsAt, sql`now()`)));
      for (const b of due) await finish(b);
      const over = await db.update(pkBattles).set({ status: "ended" }).where(and(eq(pkBattles.status, "punishment"), lt(pkBattles.punishUntil, sql`now()`))).returning();
      for (const b of over) await announce(b);
      const expired = await db
        .update(pkBattles)
        .set({ status: "cancelled" })
        .where(and(eq(pkBattles.status, "invited"), lt(pkBattles.createdAt, sql`now() - make_interval(secs => ${INVITE_SECONDS})`)))
        .returning();
      for (const b of expired) await announce(b);
      // Random match: anyone waiting too long gets a sample opponent.
      const waiting = await db.select().from(lives).where(and(eq(lives.status, "live"), isNotNull(lives.pkWaitingSince), lt(lives.pkWaitingSince, sql`now() - make_interval(secs => ${RANDOM_FALLBACK_SECONDS})`)));
      for (const l of waiting) {
        const opponent = await freeDemoLive(l.id);
        await db.update(lives).set({ pkWaitingSince: null }).where(eq(lives.id, l.id));
        if (opponent) await create(l, opponent, "active");
        else publish(rooms.user(l.hostId), "pk:nomatch", { liveId: l.id });
      }
      await keepDemoBattle();
      const active = await db.select().from(pkBattles).where(eq(pkBattles.status, "active"));
      for (const b of active) await demoGifts(io, b);
    })()
      .catch((err) => logger.error({ err }, "pk tick failed"))
      .finally(() => {
        running = false;
      });
  }, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

/** A sample live that isn't in a battle, for random matches when nobody real is waiting. */
async function freeDemoLive(except: string) {
  const busy = db.select({ id: sql`unnest(array[${pkBattles.liveA}, ${pkBattles.liveB}])` }).from(pkBattles).where(inArray(pkBattles.status, OPEN));
  const rows = await db
    .select()
    .from(lives)
    .where(and(eq(lives.demo, true), eq(lives.status, "live"), eq(lives.kind, "solo"), ne(lives.id, except), sql`${lives.id} not in ${busy}`))
    .limit(10);
  return rows.length ? pick(rows) : null;
}

/* ---------- routes ---------- */

async function myLive(userId: string, liveId: string) {
  const [l] = await db.select().from(lives).where(eq(lives.id, parseId(liveId, "live")));
  if (!l) throw notFound("live");
  if (l.hostId !== userId) throw new HttpError(403, "not_host", "Only the host can start a PK");
  if (l.status !== "live") throw new HttpError(410, "ended", "This live has ended");
  return l;
}

async function battleOr404(id: string) {
  const [b] = await db.select().from(pkBattles).where(eq(pkBattles.id, parseId(id, "battle")));
  if (!b) throw notFound("battle");
  return b;
}

export function pkRoutes() {
  const router = Router();

  /** The battle a live is in, for everyone watching it. */
  router.get("/live/:liveId", async (req, res) => {
    const b = await openBattleFor(parseId(req.params.liveId, "live"));
    res.json({ battle: b ? await pkView(b) : null });
  });

  /** Hosts who are live and free to battle, for the invite list. */
  router.get("/candidates", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const busy = db.select({ id: sql`unnest(array[${pkBattles.liveA}, ${pkBattles.liveB}])` }).from(pkBattles).where(inArray(pkBattles.status, OPEN));
    const rows = await db
      .select()
      .from(lives)
      .where(and(eq(lives.status, "live"), eq(lives.kind, "solo"), ne(lives.hostId, me), sql`${lives.id} not in ${busy}`))
      .orderBy(desc(lives.demo), desc(lives.viewers))
      .limit(30);
    const people = await peopleByIds(rows.map((r) => r.hostId));
    const records = rows.length ? await db.select({ id: users.id, wins: users.pkWins }).from(users).where(inArray(users.id, rows.map((r) => r.hostId))) : [];
    res.json({
      lives: rows
        .filter((r) => people.has(r.hostId))
        .map((r) => ({ id: r.id, title: r.title, host: people.get(r.hostId)!, viewers: r.viewers, wins: records.find((x) => x.id === r.hostId)?.wins ?? 0 })),
    });
  });

  /** Invite another live's host. Sample lives accept by themselves after a moment. */
  router.post("/invite", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z.object({ liveId: z.uuid(), opponent: z.uuid() }).parse(req.body);
    const mine = await myLive(me, body.liveId);
    const [other] = await db.select().from(lives).where(eq(lives.id, body.opponent));
    if (!other || other.status !== "live") throw new HttpError(410, "ended", "That live has ended");
    if (other.hostId === me) throw new HttpError(400, "self", "Pick someone else");
    if ((await openBattleFor(mine.id)) || (await openBattleFor(other.id))) throw new HttpError(409, "busy", "One of you is already in a PK");
    const b = await create(mine, other, "invited");
    if (other.demo) setTimeout(() => void accept(b.id).catch(() => {}), 2500);
    res.status(201).json({ battle: await pkView(b) });
  });

  async function accept(id: string) {
    const [b] = await db.select().from(pkBattles).where(eq(pkBattles.id, id));
    if (!b || b.status !== "invited") return null;
    return start(b.id);
  }

  router.post("/:id/accept", requireAuth, async (req, res) => {
    const b = await battleOr404(req.params.id);
    if (b.hostB !== currentUserId(req)) throw new HttpError(403, "not_invited", "This invite isn't for you");
    if (b.status !== "invited") throw new HttpError(409, "gone", "This invite has expired");
    const started = await accept(b.id);
    res.json({ battle: started ? await pkView(started) : null });
  });

  router.post("/:id/decline", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const b = await battleOr404(req.params.id);
    if (b.hostA !== me && b.hostB !== me) throw new HttpError(403, "not_yours", "This isn't your PK");
    if (b.status !== "invited") return void res.json({ ok: true });
    const [done] = await db.update(pkBattles).set({ status: b.hostA === me ? "cancelled" : "declined" }).where(eq(pkBattles.id, b.id)).returning();
    if (done) await announce(done);
    res.json({ ok: true });
  });

  /** Find someone to battle. If nobody real is waiting, a sample live steps in after a few seconds. */
  router.post("/random", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { liveId } = z.object({ liveId: z.uuid() }).parse(req.body);
    const mine = await myLive(me, liveId);
    if (await openBattleFor(mine.id)) throw new HttpError(409, "busy", "You're already in a PK");
    const [other] = await db
      .select()
      .from(lives)
      .where(and(eq(lives.status, "live"), isNotNull(lives.pkWaitingSince), ne(lives.id, mine.id), ne(lives.hostId, me)))
      .orderBy(lives.pkWaitingSince)
      .limit(1);
    if (other) {
      const b = await create(other, mine, "active");
      return void res.json({ battle: b ? await pkView(b) : null, waiting: false });
    }
    await db.update(lives).set({ pkWaitingSince: sql`now()` }).where(eq(lives.id, mine.id));
    res.json({ battle: null, waiting: true });
  });

  router.delete("/random", requireAuth, async (req, res) => {
    const { liveId } = z.object({ liveId: z.uuid() }).parse(req.body ?? {});
    await myLive(currentUserId(req), liveId);
    await db.update(lives).set({ pkWaitingSince: null }).where(eq(lives.id, liveId));
    res.status(204).end();
  });

  /** Same two hosts again, once the punishment minute is over or during it. */
  router.post("/:id/rematch", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const b = await battleOr404(req.params.id);
    if (b.hostA !== me && b.hostB !== me) throw new HttpError(403, "not_yours", "This isn't your PK");
    if (b.status === "punishment") await db.update(pkBattles).set({ status: "ended" }).where(eq(pkBattles.id, b.id));
    const [mine, other] = await db.select().from(lives).where(inArray(lives.id, b.hostA === me ? [b.liveA, b.liveB] : [b.liveB, b.liveA]));
    const a = [mine, other].find((l) => l?.hostId === me);
    const o = [mine, other].find((l) => l && l.hostId !== me);
    if (!a || !o || a.status !== "live" || o.status !== "live") throw new HttpError(410, "ended", "One of the lives has ended");
    if ((await openBattleFor(a.id)) || (await openBattleFor(o.id))) throw new HttpError(409, "busy", "One of you is already in a PK");
    const next = await create(a, o, "invited");
    if (o.demo) setTimeout(() => void accept(next.id).catch(() => {}), 2000);
    res.status(201).json({ battle: await pkView(next) });
  });

  /** A host leaves the battle early: the other side wins. */
  router.post("/:id/leave", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const b = await battleOr404(req.params.id);
    if (b.hostA !== me && b.hostB !== me) throw new HttpError(403, "not_yours", "This isn't your PK");
    await endPkFor(b.hostA === me ? b.liveA : b.liveB);
    res.json({ ok: true });
  });

  return router;
}
