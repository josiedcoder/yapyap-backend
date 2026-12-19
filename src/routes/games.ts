import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { bumpTask } from "../lib/tasks.js";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { gameMatches, gamePlayers, gameResults, liveStage, lives, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { announce, leave, MATCH_GAMES, MATCH_NAMES, matchView, MAX_PLAYERS, maxPlayers, move, quickMatch, start, startSolo } from "../lib/matches.js";
import { bringOnStage } from "./lives.js";
import { notify } from "../lib/notify.js";
import { parseId } from "../lib/params.js";
import { hiddenSet, peopleByIds } from "../lib/views.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { key, redis } from "../redis.js";
import { callsService } from "../lib/calls-service.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";

/** Games that report a winner. The ids match the app's. */
export const RANKED_GAMES = ["ludo", "whot", "chess", "checkers", "penalty", "snakes", "draw", "truth-dare", "basketball", "bowling", "golf", "pool"] as const;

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
    // Kept for your own history, but only refereed online matches count in Rankings.
    await db.insert(gameResults).values({ userId: me, game: body.game, result: body.result, ranked: false });
    bumpTask([me], "game");
    res.status(201).json({ ok: true });
  });

  /* ---------- online matches ---------- */

  const NAMES = MATCH_NAMES;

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
      .object({
        game: z.enum(MATCH_GAMES),
        people: z.array(z.string().uuid()).max(MAX_PLAYERS - 1).default([]),
        liveId: z.string().uuid().optional(),
        /** In your live with nobody else: play this many computer players. */
        computers: z.number().int().min(1).max(MAX_PLAYERS - 1).optional(),
      })
      .parse(req.body);
    const hour = key("matches", me, String(Math.floor(Date.now() / 3_600_000)));
    const n = await redis.incr(hour);
    if (n === 1) await redis.expire(hour, 3_600);
    if (n > 30) throw new HttpError(429, "too_many_matches", "That's a lot of requests. Give people a moment to answer.");
    const blocked = await hiddenSet(me);
    const people = [...(await peopleByIds(body.people.filter((p) => p !== me && !blocked.has(p)))).keys()];
    if (body.people.length && !people.length) throw new HttpError(400, "no_players", "Pick someone to play with");
    const seats = maxPlayers(body.game);
    if (people.length > seats - 1 || (body.computers ?? 0) > seats - 1) throw new HttpError(400, "too_many_players", `${NAMES[body.game]} is for up to ${seats} players`);
    // A game in your live: you play with people on your stage, and everyone watching sees the table.
    if (body.liveId) {
      const [live] = await db.select().from(lives).where(eq(lives.id, body.liveId));
      if (!live || live.status !== "live" || live.hostId !== me) throw new HttpError(403, "not_your_live", "You can only start a game in your own live");
      if (!people.length && !body.computers) throw new HttpError(400, "no_players", "Pick someone on your stage to play with");
      const onStage = await db.select({ userId: liveStage.userId }).from(liveStage).where(and(eq(liveStage.liveId, live.id), eq(liveStage.status, "on"), inArray(liveStage.userId, people)));
      if (onStage.length !== people.length) throw new HttpError(400, "not_on_stage", "Everyone you play with needs to be on your stage");
      const [busy] = await db.select({ id: gameMatches.id }).from(gameMatches).where(and(eq(gameMatches.liveId, live.id), inArray(gameMatches.status, ["waiting", "playing"]))).limit(1);
      if (busy) throw new HttpError(409, "game_on", "There's already a game in this live");
      // Just you and the computer: dealt now, and anyone can ask to play you.
      if (!people.length && body.computers) {
        const solo = await startSolo(me, body.game, body.computers, live.id);
        publish(rooms.live(live.id), "live:game", { liveId: live.id, id: solo.id, game: solo.game, status: solo.status });
        return void res.status(201).json(await matchView(solo, me));
      }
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

  /** Hosts playing the computer in their live right now: ask to play them instead. */
  router.get("/live", async (req, res) => {
    const game = z.enum(MATCH_GAMES).optional().parse(req.query.game || undefined);
    const rows = await db
      .select({ match: gameMatches, live: lives })
      .from(gameMatches)
      .innerJoin(lives, eq(lives.id, gameMatches.liveId))
      .where(and(eq(gameMatches.solo, true), eq(gameMatches.status, "playing"), eq(lives.status, "live"), game ? eq(gameMatches.game, game) : undefined))
      .orderBy(desc(lives.viewers))
      .limit(20);
    const hidden = await hiddenSet(req.userId);
    const hosts = await peopleByIds(rows.map((r) => r.match.hostId));
    res.json({
      games: rows
        .filter((r) => !hidden.has(r.match.hostId) && r.match.hostId !== req.userId && hosts.has(r.match.hostId))
        .map((r) => ({ matchId: r.match.id, game: r.match.game, liveId: r.live.id, title: r.live.title, viewers: r.live.viewers, host: hosts.get(r.match.hostId)! })),
    });
  });

  /** Ask a host playing the computer in their live to play you instead. */
  router.post("/matches/:id/ask", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const matchId = parseId(req.params.id, "match");
    const [m] = await db.select().from(gameMatches).where(eq(gameMatches.id, matchId));
    if (!m || (await hiddenSet(me)).has(m.hostId)) throw notFound("match");
    if (!m.solo || m.status !== "playing" || !m.liveId) throw new HttpError(409, "not_open", "This game isn't taking players");
    if (m.hostId === me) throw new HttpError(400, "own_game", "This is your game");
    const hour = key("game-asks", me, String(Math.floor(Date.now() / 3_600_000)));
    const n = await redis.incr(hour);
    if (n === 1) await redis.expire(hour, 3_600);
    if (n > 20) throw new HttpError(429, "too_many_asks", "That's a lot of asks. Give hosts a moment to answer.");
    await db
      .insert(gamePlayers)
      .values({ matchId: m.id, userId: me, status: "requested" })
      .onConflictDoUpdate({ target: [gamePlayers.matchId, gamePlayers.userId], set: { status: "requested", answeredAt: null } });
    const [row] = await db.update(gameMatches).set({ version: sql`${gameMatches.version} + 1` }).where(eq(gameMatches.id, m.id)).returning();
    await announce(row!);
    res.json(await matchView(row!, me));
  });

  /** The host says yes: the computer game ends, and a real one starts with them on stage. */
  router.post("/matches/:id/requests/:userId/accept", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m } = await matchFor(req.params.id, me);
    if (m.hostId !== me) throw new HttpError(403, "not_host", "Only the host can answer");
    const userId = parseId(req.params.userId, "person");
    const [ask] = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.userId, userId), eq(gamePlayers.status, "requested")));
    if (!ask) throw new HttpError(404, "no_request", "They're not asking any more");
    if (!m.solo || m.status !== "playing" || !m.liveId) throw new HttpError(409, "not_open", "This game already ended");
    const [live] = await db.select().from(lives).where(eq(lives.id, m.liveId));
    if (!live || live.status !== "live") throw new HttpError(409, "live_ended", "Your live has ended");
    // On stage first, so their camera is up when the game starts (and a full stage stops here).
    await bringOnStage(live.id, me, userId);
    const { old, next } = await db.transaction(async (tx) => {
      const [old] = await tx
        .update(gameMatches)
        .set({ status: "cancelled", endedAt: new Date(), turnDeadline: null, version: sql`${gameMatches.version} + 1` })
        .where(and(eq(gameMatches.id, m.id), eq(gameMatches.status, "playing")))
        .returning();
      if (!old) throw new HttpError(409, "not_open", "This game already ended");
      await tx.update(gamePlayers).set({ status: "declined", answeredAt: new Date() }).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "requested")));
      const [next] = await tx.insert(gameMatches).values({ game: m.game, hostId: me, liveId: live.id }).returning();
      await tx.insert(gamePlayers).values([
        { matchId: next!.id, userId: me, status: "joined", answeredAt: new Date(Date.now() - 1) },
        { matchId: next!.id, userId, status: "joined", answeredAt: new Date() },
      ]);
      return { old: old!, next: next! };
    });
    await announce(old);
    const started = (await start(next.id)) ?? next;
    publish(rooms.live(live.id), "live:game", { liveId: live.id, id: started.id, game: started.game, status: started.status });
    await notify(
      { userId, actorId: me, kind: "game", text: `said yes to playing ${NAMES[m.game]} with you`, target: { match: started.id } },
      { title: `🎲 You're playing ${NAMES[m.game]} live`, body: "Your game is starting on their stage", group: `match-${started.id}` },
    );
    res.json(await matchView(started, me));
  });

  router.post("/matches/:id/requests/:userId/decline", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m } = await matchFor(req.params.id, me);
    if (m.hostId !== me) throw new HttpError(403, "not_host", "Only the host can answer");
    const userId = parseId(req.params.userId, "person");
    await db.update(gamePlayers).set({ status: "declined", answeredAt: new Date() }).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.userId, userId), eq(gamePlayers.status, "requested")));
    const [row] = await db.update(gameMatches).set({ version: sql`${gameMatches.version} + 1` }).where(eq(gameMatches.id, m.id)).returning();
    await announce(row!);
    // They're no longer in the list announce() goes to.
    publish(rooms.user(userId), "match", { id: m.id, version: row!.version, status: row!.status });
    res.json(await matchView(row!, me));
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
      if (joined.length >= maxPlayers(m.game)) throw new HttpError(409, "full", "This match is full");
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
      if (joined.length >= maxPlayers(m.game)) throw new HttpError(409, "full", "This match is full");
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

  /**
   * Play again straight away. The first to ask deals a new game with the same people; it starts
   * as soon as everyone else taps Rematch too (or accepts it from their requests).
   */
  router.post("/matches/:id/rematch", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const { m, p } = await matchFor(req.params.id, me);
    if (m.status !== "done") throw new HttpError(409, "not_done", "The game isn't over yet");
    if (m.liveId || m.solo || p.status !== "joined") throw new HttpError(400, "no_rematch", "Start a new game to play again");
    const made = await db.transaction(async (tx) => {
      const [old] = await tx.select().from(gameMatches).where(eq(gameMatches.id, m.id)).for("update");
      if (old!.rematchId) {
        const [next] = await tx.select().from(gameMatches).where(eq(gameMatches.id, old!.rematchId));
        if (next && next.status !== "cancelled") return { id: next.id, created: false, others: [] as string[] };
      }
      const rows = await tx.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "joined")));
      const others = rows.map((r) => r.userId).filter((id) => id !== me);
      if (!others.length) throw new HttpError(400, "no_players", "Everyone else left. Start a new game to play again");
      const [n] = await tx.insert(gameMatches).values({ game: m.game, hostId: me }).returning();
      await tx.insert(gamePlayers).values([
        { matchId: n!.id, userId: me, status: "joined", answeredAt: new Date() },
        ...others.map((userId) => ({ matchId: n!.id, userId, status: "invited" as const })),
      ]);
      await tx.update(gameMatches).set({ rematchId: n!.id, version: old!.version + 1 }).where(eq(gameMatches.id, m.id));
      return { id: n!.id, created: true, others };
    });
    if (!made.created) {
      // Saying yes to the rematch someone else asked for.
      await db
        .update(gamePlayers)
        .set({ status: "joined", answeredAt: new Date() })
        .where(and(eq(gamePlayers.matchId, made.id), eq(gamePlayers.userId, me), eq(gamePlayers.status, "invited")));
      const waiting = await db.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, made.id), eq(gamePlayers.status, "invited")));
      if (!waiting.length) await start(made.id).catch(() => null);
      else {
        const [row] = await db.update(gameMatches).set({ version: sql`${gameMatches.version} + 1` }).where(eq(gameMatches.id, made.id)).returning();
        await announce(row!);
      }
    } else {
      const [next] = await db.select().from(gameMatches).where(eq(gameMatches.id, made.id));
      await announce(next!);
      await notify(
        made.others.map((userId) => ({ userId, actorId: me, kind: "game" as const, text: `wants a rematch in ${NAMES[m.game]}`, target: { match: made.id } })),
      );
    }
    // The finished game's screen shows who's in for another.
    const [old] = await db.update(gameMatches).set({ version: sql`${gameMatches.version} + 1` }).where(eq(gameMatches.id, m.id)).returning();
    await announce(old!);
    res.json(await fresh(made.id, me));
  });

  /**
   * Voice and video between the players: off until someone turns theirs on. GET says who's on;
   * POST gives a token to join (each player turns their own mic and camera on).
   */
  const callRoom = async (matchId: string, fresh = false) => {
    const k = key("match-call", matchId);
    const known = fresh ? null : await redis.get(k);
    if (known) return known;
    const name = `match-${matchId}-${Date.now().toString(36)}`;
    await callsService.openRoom(name, { metadata: "", maxParticipants: MAX_PLAYERS, emptyTimeoutSeconds: 15 * 60, participantEvents: "publishers" });
    await redis.set(k, name, { EX: 6 * 3600 });
    return name;
  };
  const playerOf = async (id: unknown, me: string) => {
    const { m, p } = await matchFor(id, me);
    if (p.status !== "joined" || m.liveId) throw new HttpError(403, "not_playing", "Only the players can talk here");
    return m;
  };
  router.get("/matches/:id/call", requireAuth, async (req, res) => {
    const m = await playerOf(req.params.id, currentUserId(req));
    const name = await redis.get(key("match-call", m.id));
    const on = name ? await callsService.participants(name).catch(() => [] as string[]) : [];
    res.json({ on });
  });
  router.post("/matches/:id/call", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const m = await playerOf(req.params.id, me);
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
    let room = await callRoom(m.id);
    let media;
    try {
      media = await callsService.joinToken(room, me, u?.name ?? "Player", { canPublish: true });
    } catch {
      // The room closed after sitting empty: open a new one.
      room = await callRoom(m.id, true);
      media = await callsService.joinToken(room, me, u?.name ?? "Player", { canPublish: true });
    }
    res.json({ media });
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
    const { m, p } = await matchFor(req.params.id, me);
    // Asked to play and changed your mind: just withdraw the ask.
    if (p.status === "requested") {
      await db.update(gamePlayers).set({ status: "declined", answeredAt: new Date() }).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.userId, me)));
      const [row] = await db.update(gameMatches).set({ version: sql`${gameMatches.version} + 1` }).where(eq(gameMatches.id, m.id)).returning();
      await announce(row!);
      return void res.json(await fresh(m.id, me));
    }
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
          z.object({ type: z.literal("shoot"), vx: z.number().finite(), vy: z.number().finite() }),
          z.object({ type: z.literal("bowl"), x: z.number().finite(), vx: z.number().finite(), vy: z.number().finite(), spin: z.number().finite() }),
          z.object({ type: z.literal("putt"), vx: z.number().finite(), vy: z.number().finite() }),
          z.object({ type: z.literal("cue"), vx: z.number().finite(), vy: z.number().finite(), x: z.number().finite().optional(), y: z.number().finite().optional() }),
          z.object({ type: z.literal("jump"), path: z.array(z.number().int().min(0).max(63)).min(2).max(12) }),
          z.object({ type: z.literal("chess"), from: z.string().regex(/^[a-h][1-8]$/), to: z.string().regex(/^[a-h][1-8]$/), promotion: z.enum(["q", "r", "b", "n"]).optional() }),
          z.object({ type: z.literal("kick"), u: z.number().finite(), v: z.number().finite(), p: z.number().finite() }),
          z.object({ type: z.literal("dive"), u: z.number().finite().optional(), v: z.number().finite().optional() }),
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
