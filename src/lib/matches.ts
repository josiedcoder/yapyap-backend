import { and, asc, eq, gt, inArray, lt, ne, notInArray, sql } from "drizzle-orm";
import { bumpTask } from "./tasks.js";
import { db } from "../db/client.js";
import { gameMatches, gamePlayers, gameResults, users } from "../db/schema.js";
import { basketballBot, basketballReplayMs, createBasketball, rotateBasketball, shoot as shootBasketball, type BasketballState } from "../games/basketball.js";
import { bowl, bowlingBot, bowlingReplayMs, createBowling, rotateBowling, type BowlingState } from "../games/bowling.js";
import { createGolf, golfBot, golfReplayMs, rotateGolf, stroke as strokeGolf, type GolfState } from "../games/golf.js";
import { createPool, poolBot, poolReplayMs, rotatePool, shootPool, type PoolState } from "../games/pool.js";
import { checkersMove, checkersReplayMs, computerMove as checkersComputer, newCheckers, play as playCheckers, rotateCheckers, type CheckersState } from "../games/checkers.js";
import { chessBot, chessMove, chessReplayMs, createChessMatch, rotateChess, type ChessMatchState } from "../games/chess-match.js";
import { createPenalty, penaltyAction, penaltyBot, penaltyReplayMs, rotatePenalty, type PenaltyAction, type PenaltyState } from "../games/penalty.js";
import { createSnakes, rollSnakes, rotateSnakes, snakesReplayMs, type SnakesState } from "../games/snakes.js";
import { applyLudo, createLudo, ludoBot, type Color, type LudoAction, type LudoState } from "../games/ludo.js";
import { newSeed, randomFrom } from "../games/rng.js";
import { botMove, deal, goMarket, play, type Shape, type WhotState } from "../games/whot.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { HttpError } from "./errors.js";
import { peopleByIds, type Person } from "./views.js";
import { isLeader } from "./leader.js";

// Online matches: the server deals, rolls and checks every move with the same rules the app
// uses, so nobody can fake a roll or peek at a hand. Each player is sent their own view of
// the table, turned so they are seat 0 ("you"), with other hands and the dice seed hidden.

export const MATCH_GAMES = ["ludo", "whot", "basketball", "bowling", "golf", "pool", "snakes", "chess", "checkers", "penalty"] as const;
export type MatchGame = (typeof MATCH_GAMES)[number];
export const MAX_PLAYERS = 4;
/** Seats at the table: Pool is one against one. */
export const maxPlayers = (game: MatchGame) => (SHOT_GAMES[game]?.max ?? MAX_PLAYERS);
/** How long a turn waits before the computer plays it for you (chess and checkers get longer to think). */
export const TURN_SECONDS = 30;
const turnSeconds = (game: MatchGame) => SHOT_GAMES[game]?.turnSeconds ?? TURN_SECONDS;
/** How long the computer takes over its turn in a solo game, so people watching can follow along. */
const CPU_MS = 1_800;
/** Seats the computer plays in a solo game. They aren't people, so they have no account. */
export const cpuSeat = (n: number) => `cpu:${n}`;
export const isCpu = (id: string) => id.startsWith("cpu:");
const CPU_NAMES = ["Computer", "Computer 2", "Computer 3"];
function cpuPerson(id: string): Person {
  const n = Number(id.slice(4)) || 1;
  return { id, handle: "computer", name: CPU_NAMES[n - 1] ?? "Computer", initial: "C", avatar: null, photo: null, verified: false, premium: false, city: null, country: null, town: null, job: null } as Person;
}
/** Requests nobody answered go stale. */
const INVITE_MINUTES = 30;
/** Quick match: how long you stay in the queue before it gives up. */
export const QUICK_MINUTES = 5;

type Match = typeof gameMatches.$inferSelect;
type PlayerRow = typeof gamePlayers.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type MatchAction =
  | { type: "roll" }
  | { type: "move"; token: number }
  | { type: "play"; cardId: string; request?: Shape }
  | { type: "market" }
  | { type: "shoot"; vx: number; vy: number }
  | { type: "bowl"; x: number; vx: number; vy: number; spin: number }
  | { type: "putt"; vx: number; vy: number }
  | { type: "cue"; vx: number; vy: number; x?: number; y?: number }
  | { type: "jump"; path: number[] }
  | { type: "chess"; from: string; to: string; promotion?: "q" | "r" | "b" | "n" }
  | { type: "kick"; u: number; v: number; p: number }
  | { type: "dive"; u?: number; v?: number };

type State = LudoState | WhotState | BasketballState | BowlingState | GolfState | PoolState | SnakesState | CheckersState | ChessMatchState | PenaltyState;

/**
 * Sports games played a shot at a time. The shot's outcome is worked out by the same physics
 * the app uses, step by step, so everyone sees the same ball. Nothing is hidden, so each
 * player's view is just the table turned to face them.
 */
type ShotRules = {
  max: number;
  create: (players: number, seed: number) => State;
  apply: (s: State, seat: number, a: MatchAction) => State;
  bot: (s: State, seat: number) => MatchAction;
  rotate: (s: State, seat: number) => State;
  /** How long the last shot takes to watch. */
  replayMs: (s: State) => number;
  players: (s: State) => number;
  /** Longer than the usual turn, for games that need thinking. */
  turnSeconds?: number;
};

/** Checkers says "draw"; matches count a tie as -1, like the sports games. */
const checkersTie = (s: CheckersState): State => (s.winner === "draw" ? ({ ...s, winner: -1 } as unknown as State) : s);
const checkersView = (s: State): CheckersState => ((s as { winner?: unknown }).winner === -1 ? { ...(s as CheckersState), winner: "draw" } : (s as CheckersState));
const SHOT_GAMES: Partial<Record<MatchGame, ShotRules>> = {
  basketball: {
    max: 4,
    create: (n, seed) => createBasketball(n, seed),
    apply: (s, seat, a) => (a.type === "shoot" ? shootBasketball(s as BasketballState, seat, a) : s),
    bot: (s, seat) => basketballBot(s as BasketballState, seat, 0.55),
    rotate: (s, seat) => rotateBasketball(s as BasketballState, seat),
    replayMs: (s) => basketballReplayMs(s as BasketballState),
    players: (s) => (s as BasketballState).players,
  },
  bowling: {
    max: 4,
    create: (n, seed) => createBowling(n, seed),
    apply: (s, seat, a) => (a.type === "bowl" ? bowl(s as BowlingState, seat, a) : s),
    bot: (s, seat) => bowlingBot(s as BowlingState, seat, 0.55),
    rotate: (s, seat) => rotateBowling(s as BowlingState, seat),
    replayMs: (s) => bowlingReplayMs(s as BowlingState),
    players: (s) => (s as BowlingState).players,
  },
  golf: {
    max: 4,
    create: (n, seed) => createGolf(n, seed),
    apply: (s, seat, a) => (a.type === "putt" ? strokeGolf(s as GolfState, seat, a) : s),
    bot: (s, seat) => golfBot(s as GolfState, seat, 0.55),
    rotate: (s, seat) => rotateGolf(s as GolfState, seat),
    replayMs: (s) => golfReplayMs(s as GolfState),
    players: (s) => (s as GolfState).players,
  },
  snakes: {
    max: 4,
    create: (n, seed) => createSnakes(n, seed),
    apply: (s, seat, a) => (a.type === "roll" ? rollSnakes(s as SnakesState, seat) : s),
    bot: () => ({ type: "roll" }),
    rotate: (s, seat) => rotateSnakes(s as SnakesState, seat),
    replayMs: (s) => snakesReplayMs(s as SnakesState),
    players: (s) => (s as SnakesState).positions.length,
  },
  checkers: {
    max: 2,
    create: () => newCheckers(),
    apply: (s, seat, a) => {
      if (a.type !== "jump" || !Array.isArray(a.path)) return s;
      const next = checkersMove(checkersView(s), seat, a.path);
      return next ? checkersTie(next) : s;
    },
    bot: (s, seat) => {
      // The computer plays from its own seat's side, as the rules see it.
      const m = checkersComputer(checkersView(s), "Medium");
      const path = m ? m.path : [];
      return { type: "jump", path: seat === 0 ? path : path.map((sq) => 63 - sq) };
    },
    rotate: (s, seat) => rotateCheckers(checkersView(s), seat),
    replayMs: (s) => checkersReplayMs(checkersView(s)),
    players: () => 2,
    turnSeconds: 60,
  },
  chess: {
    max: 2,
    create: () => createChessMatch(),
    apply: (s, seat, a) => (a.type === "chess" ? (chessMove(s as ChessMatchState, seat, a) ?? s) : s),
    bot: (s) => {
      const m = chessBot(s as ChessMatchState);
      return m ? { type: "chess", ...m } : { type: "chess", from: "", to: "" };
    },
    rotate: (s, seat) => rotateChess(s as ChessMatchState, seat),
    replayMs: () => chessReplayMs(),
    players: () => 2,
    turnSeconds: 90,
  },
  penalty: {
    max: 2,
    create: (_n, seed) => createPenalty(seed),
    apply: (s, seat, a) => (a.type === "kick" || a.type === "dive" ? penaltyAction(s as PenaltyState, seat, a as PenaltyAction) : s),
    bot: (s) => penaltyBot(s as PenaltyState),
    rotate: (s, seat) => rotatePenalty(s as PenaltyState, seat),
    replayMs: (s) => penaltyReplayMs(s as PenaltyState),
    players: () => 2,
  },
  pool: {
    max: 2,
    create: (_n, seed) => createPool(seed),
    apply: (s, seat, a) => (a.type === "cue" ? shootPool(s as PoolState, seat, a) : s),
    bot: (s, seat) => poolBot(s as PoolState, seat, 0.55),
    rotate: (s, seat) => rotatePool(s as PoolState, seat),
    replayMs: (s) => poolReplayMs(s as PoolState),
    players: (s) => (s as PoolState).players,
  },
};
const replayMs = (game: MatchGame, s: State) => SHOT_GAMES[game]?.replayMs(s) ?? 0;

const seatColors: Record<number, Color[]> = { 2: ["blue", "green"], 3: ["blue", "red", "green"], 4: ["blue", "red", "green", "yellow"] };

function startState(game: MatchGame, players: number): State {
  const seed = newSeed();
  const shot = SHOT_GAMES[game];
  if (shot) return shot.create(players, seed);
  return game === "ludo" ? createLudo(seatColors[players]!, seed) : deal(players, 5, randomFrom(seed));
}

/** The next state, or null when the move isn't allowed right now. */
function apply(game: MatchGame, s: State, seat: number, a: MatchAction): State | null {
  let next: State;
  const shot = SHOT_GAMES[game];
  if (shot) next = shot.apply(s, seat, a);
  else if (game === "ludo") {
    if (a.type !== "roll" && a.type !== "move") return null;
    next = applyLudo(s as LudoState, seat, a as LudoAction);
  } else {
    if (a.type === "play") next = play(s as WhotState, seat, a.cardId, a.request);
    else if (a.type === "market") next = goMarket(s as WhotState, seat);
    else return null;
  }
  return next === s ? null : next;
}

function botAction(game: MatchGame, s: State, seat: number): MatchAction {
  const shot = SHOT_GAMES[game];
  if (shot) return shot.bot(s, seat);
  if (game === "ludo") return ludoBot(s as LudoState, seat);
  const m = botMove(s as WhotState, seat);
  return m.cardId ? { type: "play", cardId: m.cardId, request: m.request } : { type: "market" };
}

/** Plays out a seat's whole turn for them (a Ludo turn can be a roll, a move and a bonus roll). */
function playTurnFor(game: MatchGame, s: State, seat: number): State {
  let state = s;
  // In the sports games the computer takes one shot at a time, so people can watch each.
  const most = SHOT_GAMES[game] ? 1 : 12;
  for (let i = 0; i < most && state.winner === undefined && state.turn === seat; i++) {
    const next = apply(game, state, seat, botAction(game, state, seat));
    if (!next) break;
    state = next;
  }
  return state;
}

/* ---------- each player's view ---------- */

function viewState(game: MatchGame, s: State, mySeat: number): unknown {
  const shot = SHOT_GAMES[game];
  if (shot) return shot.rotate(s, mySeat);
  const n = game === "ludo" ? (s as LudoState).colors.length : (s as WhotState).hands.length;
  const rot = (seat: number) => (seat - mySeat + n) % n;
  const from = (i: number) => (i + mySeat) % n;
  if (game === "ludo") {
    const l = s as LudoState;
    return {
      ...l,
      seed: 0,
      colors: l.colors.map((_, i) => l.colors[from(i)]),
      tokens: l.tokens.map((_, i) => l.tokens[from(i)]),
      turn: rot(l.turn),
      winner: l.winner === undefined ? undefined : rot(l.winner),
      events: l.events.map((e) => ({ ...e, seat: rot(e.seat), ...("victim" in e ? { victim: rot(e.victim) } : {}) })),
    };
  }
  const w = s as WhotState;
  const hidden = (seat: number, count: number) => Array.from({ length: count }, (_, k) => ({ id: `hidden-${seat}-${k}`, shape: "circle", n: 0 }));
  return {
    ...w,
    hands: w.hands.map((_, i) => (i === 0 ? w.hands[mySeat] : hidden(i, w.hands[from(i)]!.length))),
    market: hidden(-1, w.market.length),
    turn: rot(w.turn),
    winner: w.winner === undefined ? undefined : rot(w.winner),
    events: w.events.map((e) => ("seat" in e ? { ...e, seat: rot(e.seat) } : e)),
  };
}

/** Someone watching a match in a live: the table as the host sits, with every hand face down. */
function watchState(game: MatchGame, s: State): unknown {
  const v = viewState(game, s, 0) as Record<string, unknown>;
  // Nobody watching sees where a penalty's going before the keeper dives.
  if (game === "penalty") return { ...v, pending: null };
  if (game === "ludo" || SHOT_GAMES[game]) return v;
  const w = s as WhotState;
  return { ...v, hands: w.hands.map((h, i) => Array.from({ length: h.length }, (_, k) => ({ id: `hidden-${i}-${k}`, shape: "circle", n: 0 }))) };
}

export type MatchPlayer = { person: Person; status: PlayerRow["status"]; seat: number | null; bot: boolean; host: boolean };

export async function matchView(m: Match, viewer: string) {
  const rows = await db.select().from(gamePlayers).where(eq(gamePlayers.matchId, m.id)).orderBy(asc(gamePlayers.createdAt));
  const people = await peopleByIds([m.hostId, ...rows.map((r) => r.userId)]);
  const seats = m.seats ?? [];
  for (const id of seats) if (isCpu(id)) people.set(id, cpuPerson(id));
  const mySeat = seats.indexOf(viewer);
  const n = seats.length;
  const statusOf = (id: string) => rows.find((r) => r.userId === id)?.status ?? "joined";
  let players: MatchPlayer[];
  if (n) {
    // Seated players in turn order, starting with you.
    players = seats.map((id, i) => ({
      person: people.get(id)!,
      status: statusOf(id),
      seat: mySeat >= 0 ? (i - mySeat + n) % n : i,
      bot: isCpu(id) || statusOf(id) === "left",
      host: id === m.hostId,
    }));
    players.sort((a, b) => a.seat! - b.seat!);
  } else {
    players = [m.hostId, ...rows.filter((r) => r.userId !== m.hostId && r.status !== "requested").map((r) => r.userId)].map((id) => ({
      person: people.get(id)!,
      status: statusOf(id),
      seat: null,
      bot: false,
      host: id === m.hostId,
    }));
  }
  const mine = rows.find((r) => r.userId === viewer);
  // A rematch someone asked for: who's in so far, so the others can say yes in one tap.
  const again = m.rematchId
    ? await db.select({ userId: gamePlayers.userId, status: gamePlayers.status }).from(gamePlayers).where(eq(gamePlayers.matchId, m.rematchId))
    : [];
  const [next] = m.rematchId ? await db.select({ status: gameMatches.status }).from(gameMatches).where(eq(gameMatches.id, m.rematchId)) : [];
  return {
    id: m.id,
    game: m.game,
    status: m.status,
    version: m.version,
    isHost: m.hostId === viewer,
    me: mine?.status ?? null,
    players: players.filter((p) => p.person),
    deadline: m.status === "playing" ? (m.turnDeadline?.toISOString() ?? null) : null,
    state: m.state && mySeat >= 0 ? viewState(m.game, m.state as State, mySeat) : m.state && m.liveId ? watchState(m.game, m.state as State) : null,
    /** You're watching (in a live), not playing: seat 0 is the host, and no hand is shown. */
    watching: mySeat < 0 && !!m.liveId && !!m.state,
    liveId: m.liveId,
    winner: m.winnerId ? (people.get(m.winnerId) ?? null) : winnerSeat(m) !== null && isCpu(seats[winnerSeat(m)!] ?? "") ? cpuPerson(seats[winnerSeat(m)!]!) : null,
    /** The host against the computer: it doesn't count in Rankings, and anyone can ask to play. */
    solo: m.solo,
    /** People asking to play the host (only the host sees them). */
    requests: viewer === m.hostId && m.solo ? rows.filter((r) => r.status === "requested").flatMap((r) => (people.get(r.userId) ? [people.get(r.userId)!] : [])) : [],
    /** A quick match still looking for a second player. */
    open: m.open,
    rematch:
      m.rematchId && next && next.status !== "cancelled"
        ? {
            id: m.rematchId,
            status: next.status,
            ready: again.filter((r) => r.status === "joined").flatMap((r) => (people.get(r.userId) ? [people.get(r.userId)!] : [])),
            meIn: again.some((r) => r.userId === viewer && r.status === "joined"),
          }
        : null,
    createdAt: m.createdAt.toISOString(),
  };
}

/** Seats nobody has to think about: the computer, and sample players in the sample lives' games. */
async function quickSeat(tx: Tx, m: Match, id: string) {
  if (isCpu(id)) return true;
  if (!m.liveId || !id) return false;
  const [u] = await tx.select({ demo: users.demo }).from(users).where(eq(users.id, id));
  return !!u?.demo;
}

function winnerSeat(m: Match) {
  const w = (m.state as State | null)?.winner;
  return m.status === "done" && typeof w === "number" && w >= 0 ? w : null;
}

/** The host against 1–3 computer players in their live: dealt straight away. */
export async function startSolo(hostId: string, game: MatchGame, computers: number, liveId: string) {
  const seats = [hostId, ...Array.from({ length: computers }, (_, i) => cpuSeat(i + 1))];
  return db.transaction(async (tx) => {
    const [m] = await tx
      .insert(gameMatches)
      .values({ game, hostId, liveId, solo: true, status: "playing", seats, state: startState(game, seats.length), version: 1, startedAt: new Date(), turnDeadline: new Date(Date.now() + turnSeconds(game) * 1000) })
      .returning();
    await tx.insert(gamePlayers).values({ matchId: m!.id, userId: hostId, status: "joined", answeredAt: new Date() });
    return m!;
  });
}

/* ---------- changes ---------- */

/** Tells everyone in the match that it changed; their apps fetch their own view. */
export async function announce(m: Pick<Match, "id" | "version" | "status"> & { liveId?: string | null }) {
  // Everyone watching the live fetches the table too.
  if (m.liveId) publish(rooms.live(m.liveId), "match", { id: m.id, version: m.version, status: m.status, liveId: m.liveId });
  const rows = await db.select({ userId: gamePlayers.userId, status: gamePlayers.status }).from(gamePlayers).where(eq(gamePlayers.matchId, m.id));
  for (const r of rows) if (r.status !== "declined") publish(rooms.user(r.userId), "match", { id: m.id, version: m.version, status: m.status });
}

async function lock(tx: Tx, id: string) {
  const [m] = await tx.select().from(gameMatches).where(eq(gameMatches.id, id)).for("update");
  return m;
}

async function leftSeats(tx: Tx, m: Match) {
  const rows = await tx.select().from(gamePlayers).where(and(eq(gamePlayers.matchId, m.id), eq(gamePlayers.status, "left")));
  return new Set((m.seats ?? []).flatMap((id, i) => (rows.some((r) => r.userId === id) ? [i] : [])));
}

/**
 * Saves a new state: the computer plays any seats whose players left, the turn clock
 * restarts, and a finished game is recorded for the rankings.
 */
async function save(tx: Tx, m: Match, state: State) {
  const gone = await leftSeats(tx, m);
  const seats = m.seats ?? [];
  let s = state;
  // If every person left (the computer doesn't count), the game just ends where it is.
  if (seats.every((id, i) => isCpu(id) || gone.has(i))) {
    const [row] = await tx.update(gameMatches).set({ status: "cancelled", state: s, version: m.version + 1, endedAt: new Date(), turnDeadline: null }).where(eq(gameMatches.id, m.id)).returning();
    return row!;
  }
  for (let i = 0; i < 40 && s.winner === undefined && gone.has(s.turn); i++) s = playTurnFor(m.game, s, s.turn);
  // -1 is a tie (the sports games can end level).
  const tie = s.winner === -1;
  const winner = typeof s.winner === "number" && !tie ? (seats[s.winner] ?? null) : null;
  const winnerId = winner && !isCpu(winner) ? winner : null;
  const done = s.winner !== undefined;
  // The computer's (and sample players') turns come round quickly, but not so fast nobody watching can follow.
  // Sports games also wait for the last shot to finish playing out on screen.
  const next = done ? null : new Date(Date.now() + replayMs(m.game, s) + ((await quickSeat(tx, m, seats[s.turn] ?? "")) ? CPU_MS : turnSeconds(m.game) * 1000));
  const [row] = await tx
    .update(gameMatches)
    .set({
      state: s,
      version: m.version + 1,
      turnDeadline: next,
      ...(done ? { status: "done" as const, winnerId, endedAt: new Date() } : {}),
    })
    .where(eq(gameMatches.id, m.id))
    .returning();
  // Any finished game counts for the daily task, practice too.
  if (done && m.seats) bumpTask(m.seats.filter((id) => !isCpu(id)), "game");
  // Games against the computer are practice: they don't count in Rankings.
  if (done && m.seats && !m.solo) {
    const results = m.seats.filter((id, i) => !gone.has(i) || id === winnerId).map((userId) => ({ userId, game: m.game, result: tie ? ("draw" as const) : userId === winnerId ? ("win" as const) : ("loss" as const) }));
    if (results.length) await tx.insert(gameResults).values(results);
  }
  return row!;
}

export const MATCH_NAMES: Record<MatchGame, string> = { ludo: "Ludo", whot: "Whot", basketball: "Basketball Shootout", bowling: "Bowling", golf: "Mini Golf", pool: "Pool", snakes: "Snakes & Ladders", chess: "Chess", checkers: "Checkers", penalty: "Penalty Shootout" };

let saved: ((m: Match) => void) | null = null;
/** Called after each move (yours or the clock's): the turn and result pushes hang off this. */
export function onMatchMoved(fn: (m: Match) => void) {
  saved = fn;
}

/** A refused match action; the error handler sends its status and message to the app. */
export class MatchError extends HttpError {
  constructor(code: string, message: string, status = 400) {
    super(status, code, message);
  }
}

/** A player's move. `version` is what their screen showed; an out-of-date tap is refused. */
export async function move(id: string, userId: string, version: number, action: MatchAction) {
  const row = await db.transaction(async (tx) => {
    const m = await lock(tx, id);
    if (!m) throw new MatchError("not_found", "That match is gone", 404);
    if (m.status !== "playing") throw new MatchError("not_playing", "This match isn't being played right now", 409);
    if (m.version !== version) throw new MatchError("stale", "The table changed. Take another look.", 409);
    const seat = (m.seats ?? []).indexOf(userId);
    if (seat < 0) throw new MatchError("not_in_match", "You're not playing in this match", 403);
    const s = m.state as State;
    if (s.turn !== seat) throw new MatchError("not_your_turn", "Wait for your turn", 409);
    const next = apply(m.game, s, seat, action);
    if (!next) throw new MatchError("bad_move", "That move isn't allowed", 400);
    return save(tx, m, next);
  });
  await announce(row);
  saved?.(row);
  return row;
}

/** Deals and starts. Needs the host and at least one other player in. */
export async function start(id: string) {
  const row = await db.transaction(async (tx) => {
    const m = await lock(tx, id);
    if (!m || m.status !== "waiting") return null;
    const joined = await tx
      .select()
      .from(gamePlayers)
      .where(and(eq(gamePlayers.matchId, id), eq(gamePlayers.status, "joined")))
      .orderBy(asc(gamePlayers.answeredAt));
    const seats = [m.hostId, ...joined.map((j) => j.userId).filter((u) => u !== m.hostId)].slice(0, maxPlayers(m.game));
    if (seats.length < 2) throw new MatchError("not_enough", "Wait for at least one person to join", 409);
    const [r] = await tx
      .update(gameMatches)
      .set({ status: "playing", seats, state: startState(m.game, seats.length), version: m.version + 1, startedAt: new Date(), turnDeadline: new Date(Date.now() + turnSeconds(m.game) * 1000) })
      .where(eq(gameMatches.id, id))
      .returning();
    return r!;
  });
  if (row) await announce(row);
  return row;
}

/** Leaving mid-game hands your seat to the computer; leaving before it starts just drops you. */
export async function leave(id: string, userId: string) {
  const row = await db.transaction(async (tx) => {
    const m = await lock(tx, id);
    if (!m) return null;
    if (m.status === "waiting" && m.hostId === userId) {
      const [r] = await tx.update(gameMatches).set({ status: "cancelled", version: m.version + 1, endedAt: new Date() }).where(eq(gameMatches.id, id)).returning();
      return r!;
    }
    await tx.update(gamePlayers).set({ status: m.status === "waiting" ? "declined" : "left", answeredAt: new Date() }).where(and(eq(gamePlayers.matchId, id), eq(gamePlayers.userId, userId)));
    if (m.status !== "playing") {
      const [r] = await tx.update(gameMatches).set({ version: m.version + 1 }).where(eq(gameMatches.id, id)).returning();
      return r!;
    }
    return save(tx, m, m.state as State);
  });
  if (row) await announce(row);
  return row;
}

/**
 * Quick match: takes the seat in the oldest match someone else opened for this game, or opens
 * one and waits there. Two players, real people only; nobody you've blocked (or who blocked you).
 * Returns the match and the host to tell, when you were the one who completed it.
 */
export async function quickMatch(userId: string, game: MatchGame, avoid: string[]): Promise<{ match: Match; joinedHost: string | null }> {
  // Already in the queue for this game: stay in the same place.
  const [mine] = await db
    .select()
    .from(gameMatches)
    .where(and(eq(gameMatches.hostId, userId), eq(gameMatches.game, game), eq(gameMatches.open, true), eq(gameMatches.status, "waiting")))
    .limit(1);
  if (mine) return { match: mine, joinedHost: null };
  for (let attempt = 0; attempt < 3; attempt++) {
    const taken = await db.transaction(async (tx) => {
      const [m] = await tx
        .select()
        .from(gameMatches)
        .where(
          and(
            eq(gameMatches.game, game),
            eq(gameMatches.open, true),
            eq(gameMatches.status, "waiting"),
            ne(gameMatches.hostId, userId),
            gt(gameMatches.createdAt, new Date(Date.now() - QUICK_MINUTES * 60_000)),
            avoid.length ? notInArray(gameMatches.hostId, avoid) : undefined,
          ),
        )
        .orderBy(asc(gameMatches.createdAt))
        .limit(1)
        .for("update", { skipLocked: true });
      if (!m) return null;
      await tx.update(gameMatches).set({ open: false }).where(eq(gameMatches.id, m.id));
      await tx.insert(gamePlayers).values({ matchId: m.id, userId, status: "joined", answeredAt: new Date() }).onConflictDoUpdate({
        target: [gamePlayers.matchId, gamePlayers.userId],
        set: { status: "joined", answeredAt: new Date() },
      });
      return m;
    });
    if (!taken) break;
    const started = await start(taken.id).catch(() => null);
    if (started) {
      // Both of you are playing now: leave any other quick-match queues.
      const others = await db
        .update(gameMatches)
        .set({ status: "cancelled", open: false, endedAt: new Date(), version: sql`${gameMatches.version} + 1` })
        .where(and(inArray(gameMatches.hostId, [userId, taken.hostId]), eq(gameMatches.open, true), eq(gameMatches.status, "waiting")))
        .returning();
      for (const o of others) await announce(o);
      return { match: started, joinedHost: taken.hostId };
    }
    // The other player gave up just then: look again.
  }
  const match = await db.transaction(async (tx) => {
    const [m] = await tx.insert(gameMatches).values({ game, hostId: userId, open: true }).returning();
    await tx.insert(gamePlayers).values({ matchId: m!.id, userId, status: "joined", answeredAt: new Date() });
    return m!;
  });
  return { match, joinedHost: null };
}

/* ---------- the clock ---------- */

/** Plays overdue turns for whoever went quiet, and retires requests nobody answered. */
export async function tickMatches() {
  const overdue = await db
    .select({ id: gameMatches.id })
    .from(gameMatches)
    .where(and(eq(gameMatches.status, "playing"), lt(gameMatches.turnDeadline, new Date())))
    .limit(25);
  for (const { id } of overdue) {
    try {
      const row = await db.transaction(async (tx) => {
        const m = await lock(tx, id);
        if (!m || m.status !== "playing" || !m.turnDeadline || m.turnDeadline > new Date()) return null;
        const s = m.state as State;
        return save(tx, m, playTurnFor(m.game, s, s.turn));
      });
      if (row) {
        await announce(row);
        saved?.(row);
      }
    } catch (err) {
      logger.warn({ err, id }, "couldn't play an overdue turn");
    }
  }
  const stale = await db
    .update(gameMatches)
    .set({ status: "cancelled", endedAt: new Date(), version: sql`${gameMatches.version} + 1` })
    .where(and(eq(gameMatches.status, "waiting"), lt(gameMatches.createdAt, new Date(Date.now() - INVITE_MINUTES * 60_000))))
    .returning();
  for (const m of stale) await announce(m);
  // Quick matches nobody took.
  const unmatched = await db
    .update(gameMatches)
    .set({ status: "cancelled", open: false, endedAt: new Date(), version: sql`${gameMatches.version} + 1` })
    .where(and(eq(gameMatches.status, "waiting"), eq(gameMatches.open, true), lt(gameMatches.createdAt, new Date(Date.now() - QUICK_MINUTES * 60_000))))
    .returning();
  for (const m of unmatched) await announce(m);
}

let clock: NodeJS.Timeout | undefined;
export function startMatchClock() {
  if (clock) return;
  clock = setInterval(() => {
    void isLeader("matches", 3_000)
      .then((lead) => (lead ? tickMatches() : undefined))
      .catch((err: unknown) => logger.warn({ err }, "match clock failed"));
  }, 3_000);
  clock.unref();
}

export async function playersIn(ids: string[]) {
  if (!ids.length) return [];
  return db.select().from(gamePlayers).where(inArray(gamePlayers.matchId, ids));
}
