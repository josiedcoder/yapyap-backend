import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { gameMatches, gamePlayers, gameResults, liveStage, lives, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { announce, leave, MATCH_GAMES, matchView, MAX_PLAYERS, move, quickMatch, start } from "../lib/matches.js";
import { notify } from "../lib/notify.js";
import { parseId } from "../lib/params.js";
import { hiddenSet, peopleByIds } from "../lib/views.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { key, redis } from "../redis.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";

/** Games that report a winner. The ids match the app's. */
export const RANKED_GAMES = ["ludo", "whot", "snakes", "draw", "truth-dare", "table-tennis", "race", "arena"] as const;

export function gameRoutes() {
  const router = Router();

  /** The phone reports a finished game: win, loss or draw. */
  router.post("/results", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z.object({ game: z.enum(RANKED_GAMES), result: z.enum(["win", "loss", "draw"]) }).parse(req.body);
    // A game takes minutes; more than this an hour isn't real play.
    const hour = key("game-results", me, String(Math.floor(Date.now() / 3_600_000)));
    const n = await redis.incr(hour);
    if (n === 1) await redis.expire(hour, 3_600);
    if (n > 40) throw new HttpError(429, "too_many_games", "That's a lot of games. Take a break and come back soon.");
    await db.insert(gameResults).values({ userId: me, game: body.game, result: body.result });
    res.status(201).json({ ok: true });
  });

  /* ---------- online matches ---------- */

  const NAMES: Record<(typeof MATCH_GAMES)[number], string> = { ludo: "Ludo", whot: "Whot" };

  /** Requests to you, and matches you're in that are waiting or being played. */
  router.get("/requests", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const mineRows = await db
      .select({ match: gameMatches, status: gamePlayers.status })
      .from(gamePlayers)
      .innerJoin(gameMatches, eq(gameMatches.id, gamePlayers.matchId))
      .where(and(eq(gamePlayers.userId, me), inArray(gameMatches.status, ["waiting", "playing"])))
      .orderBy(desc(gameMatches.createdAt))
      .limit(40);
    const recentRows = await db
      .select({ match: gameMatches })
      .from(gamePlayers)
      .innerJoin(gameMatches, eq(gameMatches.id, gamePlayers.matchId))
      .where(and(eq(gamePlayers.userId, me), eq(gameMatches.status, "done")))
      .orderBy(desc(gameMatches.endedAt))
      .limit(5);
    const summary = async (m: typeof gameMatches.$inferSelect) => {
      const v = await matchView(m, me);
      return { id: v.id, game: v.game, status: v.status, isHost: v.isHost, me: v.me, players: v.players, winner: v.winner, createdAt: v.createdAt, myTurn: v.state ? (v.state as { turn: number }).turn === 0 : false };
    };
    res.json({
      incoming: await Promise.all(mineRows.filter((r) => r.status === "invited" && r.match.status === "waiting").map((r) => summary(r.match))),
      mine: await Promise.all(mineRows.filter((r) => r.status === "joined").map((r) => summary(r.match))),
      recent: await Promise.all(recentRows.map((r) => summary(r.match))),
    });
  });

  /**
   * Ask people to play, or (with nobody) open a match to share as a link. You're seated first;
   * it starts when you start it, or when everyone you asked has said yes.
   */
  router.post("/matches", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({ game: z.enum(MATCH_GAMES), people: z.array(z.string().uuid()).max(MAX_PLAYERS - 1).default([]), liveId: z.string().uuid().optional() })
      .parse(req.body);
    const hour = key("matches", me, String(Math.floor(Date.now() / 3_600_000)));
    const n = await redis.incr(hour);
    if (n === 1) await redis.expire(hour, 3_600);
    if (n > 30) throw new HttpError(429, "too_many_matches", "That's a lot of requests. Give people a moment to answer.");
    const blocked = await hiddenSet(me);
    const people = [...(await peopleByIds(body.people.filter((p) => p !== me && !blocked.has(p)))).keys()];
    if (body.people.length && !people.length) throw new HttpError(400, "no_players", "Pick someone to play with");
    // A game in your live: you play with people on your stage, and everyone watching sees the table.
    if (body.liveId) {
      const [live] = await db.select().from(lives).where(eq(lives.id, body.liveId));
      if (!live || live.status !== "live" || live.hostId !== me) throw new HttpError(403, "not_your_live", "You can only start a game in your own live");
      if (!people.length) throw new HttpError(400, "no_players", "Pick someone on your stage to play with");
      const onStage = await db.select({ userId: liveStage.userId }).from(liveStage).where(and(eq(liveStage.liveId, live.id), eq(liveStage.status, "on"), inArray(liveStage.userId, people)));
      if (onStage.length !== people.length) throw new HttpError(400, "not_on_stage", "Everyone you play with needs to be on your stage");
      const [busy] = await db.select({ id: gameMatches.id }).from(gameMatches).where(and(eq(gameMatches.liveId, live.id), inArray(gameMatches.status, ["waiting", "playing"]))).limit(1);
      if (busy) throw new HttpError(409, "game_on", "There's already a game in this live");
    }
    const match = await db.transaction(async (tx) => {
      const [m] = await tx.insert(gameMatches).values({ game: body.game, hostId: me, liveId: body.liveId ?? null }).returning();
      await tx.insert(gamePlayers).values([
        { matchId: m!.id, userId: me, status: "joined", answeredAt: new Date() },
        ...people.map((userId) => ({ matchId: m!.id, userId, status: "invited" as const })),
      ]);
      return m!;
    });
    if (people.length) {
      await notify(
        people.map((userId) => ({ userId, actorId: me, kind: "game" as const, text: `wants to play ${NAMES[body.game]} with you`, target: { match: match.id } })),
      );
    }
    if (match.liveId) publish(rooms.live(match.liveId), "live:game", { liveId: match.liveId, id: match.id, game: match.game, status: match.status });
    res.status(201).json(await matchView(match, me));
  });

  /** Play anyone: pairs you with someone else looking for this game, or puts you first in line. */
  router.post("/quick", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { game } = z.object({ game: z.enum(MATCH_GAMES) }).parse(req.body);
    const hour = key("quick", me, String(Math.floor(Date.now() / 3_600_000)));
    const n = await redis.incr(hour);
    if (n === 1) await redis.expire(hour, 3_600);
    if (n > 60) throw new HttpError(429, "too_many_matches", "That's a lot of games. Take a break and come back soon.");
    const { match, joinedHost } = await quickMatch(me, game, [...(await hiddenSet(me))]);
    if (joinedHost) {
      await notify({ userId: joinedHost, actorId: me, kind: "game", text: `joined your ${NAMES[game]} game`, target: { match: match.id } }, { title: `🎲 Found a player for ${NAMES[game]}`, body: "Your game is starting", group: `match-${match.id}` });
    }
    res.status(joinedHost ? 200 : 201).json(await matchView(match, me));
  });

  const matchFor = async (id: unknown, me: string) => {
    const matchId = parseId(id, "match");
    const [m] = await db.select().from(gameMatches).where(eq(gameMatches.id, matchId));
    if (!m) throw notFound("match");
    const [p] = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.userId, me)));
    if (!p) throw notFound("match");
    return { m, p };
  };
  const fresh = async (id: string, me: string) => {
    const [m] = await db.select().from(gameMatches).where(eq(gameMatches.id, id));
    return matchView(m!, me);
  };

  router.get("/matches/:id", async (req, res) => {
    const matchId = parseId(req.params.id, "match");
    const [m] = await db.select().from(gameMatches).where(eq(gameMatches.id, matchId));
    if (!m) throw notFound("match");
    // Signed out, you can still watch a game in a live.
    if (!req.userId) {
      if (!m.liveId) throw new HttpError(401, "unauthenticated", "Sign in to see this match");
      return void res.json(await matchView(m, ""));
    }
    const me = req.userId;
    const [p] = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.userId, me)));
    // Someone with the link who isn't in it yet sees the waiting room and can join;
    // a game played in a live can be watched by anyone in it.
    if (!p && ((m.status !== "waiting" && !m.liveId) || (await hiddenSet(me)).has(m.hostId))) throw notFound("match");
    res.json(await matchView(m, me));
  });

  /** Joins a waiting match from its link. The host starts it when everyone they want is in. */
  router.post("/matches/:id/join", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const matchId = parseId(req.params.id, "match");
    const [m] = await db.select().from(gameMatches).where(eq(gameMatches.id, matchId));
    if (!m || (await hiddenSet(me)).has(m.hostId)) throw notFound("match");
    if (m.liveId) throw new HttpError(403, "live_game", "The host picks who plays from their stage");
    if (m.status !== "waiting") throw new HttpError(409, "not_waiting", m.status === "playing" ? "This match already started" : "This match has ended");
    const joined = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "joined")));
    if (!joined.some((j) => j.userId === me)) {
      if (joined.length >= MAX_PLAYERS) throw new HttpError(409, "full", "This match is full");
      await db
        .insert(gamePlayers)
        .values({ matchId: m.id, userId: me, status: "joined", answeredAt: new Date() })
        .onConflictDoUpdate({ target: [gamePlayers.matchId, gamePlayers.userId], set: { status: "joined", answeredAt: new Date() } });
      // A quick match taken by link isn't up for grabs any more.
      const [row] = await db.update(gameMatches).set({ version: m.version + 1, open: false }).where(eq(gameMatches.id, m.id)).returning();
      await announce(row!);
      await notify(
        { userId: m.hostId, actorId: me, kind: "game", text: `joined your ${NAMES[m.game]} game`, target: { match: m.id } },
        { title: `🎲 Someone joined your ${NAMES[m.game]} game`, body: "Start it when everyone's in", group: `match-${m.id}` },
      );
    }
    res.json(await fresh(m.id, me));
  });

  router.post("/matches/:id/accept", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m, p } = await matchFor(req.params.id, me);
    if (m.status !== "waiting") throw new HttpError(409, "not_waiting", m.status === "playing" ? "This match already started" : "This request has ended");
    if (p.status !== "joined") {
      const joined = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "joined")));
      if (joined.length >= MAX_PLAYERS) throw new HttpError(409, "full", "This match is full");
      await db.update(gamePlayers).set({ status: "joined", answeredAt: new Date() }).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.userId, me)));
      const [row] = await db.update(gameMatches).set({ version: m.version + 1 }).where(eq(gameMatches.id, m.id)).returning();
      await announce(row!);
    }
    // Everyone said yes: deal.
    const waiting = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "invited")));
    if (!waiting.length) await start(m.id).catch(() => null);
    res.json(await fresh(m.id, me));
  });

  router.post("/matches/:id/decline", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m } = await matchFor(req.params.id, me);
    if (m.status === "waiting") {
      await leave(m.id, me);
      // Everyone else already said yes: deal for them.
      const left = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "invited")));
      const joined = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "joined")));
      if (!left.length && joined.length >= 2) await start(m.id).catch(() => null);
    }
    res.json({ ok: true });
  });

  router.post("/matches/:id/start", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m } = await matchFor(req.params.id, me);
    if (m.hostId !== me) throw new HttpError(403, "not_host", "Only the person who asked can start");
    await start(m.id);
    res.json(await fresh(m.id, me));
  });

  router.post("/matches/:id/leave", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m } = await matchFor(req.params.id, me);
    if (m.status === "waiting" || m.status === "playing") await leave(m.id, me);
    res.json(await fresh(m.id, me));
  });

  router.post("/matches/:id/move", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m } = await matchFor(req.params.id, me);
    const body = z
      .object({
        version: z.number().int(),
        action: z.discriminatedUnion("type", [
          z.object({ type: z.literal("roll") }),
          z.object({ type: z.literal("move"), token: z.number().int().min(0).max(3) }),
          z.object({ type: z.literal("play"), cardId: z.string().max(20), request: z.enum(["circle", "triangle", "cross", "square", "star"]).optional() }),
          z.object({ type: z.literal("market") }),
        ]),
      })
      .parse(req.body);
    const row = await move(m.id, me, body.version, body.action);
    res.json(await matchView(row, me));
  });

  return router;
}

/**
 * Sample players keep the gaming rankings alive: a history when there is none yet, then a
 * game every couple of minutes. Real players rank alongside them.
 */
export async function demoGames() {
  const demo = await db.select({ id: users.id }).from(users).where(eq(users.demo, true));
  if (!demo.length) return;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(Math.random() * xs.length)]!;
  // Some players are better than others, so the board has a shape.
  const skill = new Map(demo.map((d, i) => [d.id, 0.25 + ((i * 37) % 60) / 100]));
  const one = (ago: number) => {
    const userId = pick(demo).id;
    const r = Math.random();
    const result = r < skill.get(userId)! ? "win" : r > 0.95 ? "draw" : "loss";
    return { userId, game: pick(RANKED_GAMES), result, createdAt: new Date(Date.now() - ago) } as const;
  };
  const [has] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(gameResults)
    .innerJoin(users, and(eq(users.id, gameResults.userId), eq(users.demo, true)));
  if (!has?.n) {
    const rows = Array.from({ length: 900 }, () => one(Math.random() * 30 * 86_400_000));
    await db.insert(gameResults).values(rows);
    logger.info({ rows: rows.length }, "sample game history added");
  }
  await db.insert(gameResults).values(one(0));
}
