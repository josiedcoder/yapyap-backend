// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/basketball.ts) by scripts/sync-game-rules.mjs: don't edit here.
/**
 * Basketball Shootout: five racks of five balls, each rack a step further out; the last ball
 * of every rack is the money ball, worth 2. Players take turns a rack at a time. Most points
 * wins.
 *
 * The court is drawn side-on, in metres: the hoop's centre is at x = 0, the floor is y = 0,
 * and the shooter stands to the left. A shot is the ball's release velocity. The flight is
 * worked out step by step with plain arithmetic only (no trig), so the phone, the server and
 * everyone watching get exactly the same bounce off the rim.
 */
import { nextRandom } from "./rng.js";

export const RACKS = 5;
export const BALLS = 5;
/** How far from the hoop each rack is, in metres (the last two are beyond the 3-point line). */
export const RACK_DIST = [4.2, 5.0, 5.8, 6.75, 7.4];
export const RIM = { y: 3.05, r: 0.2286 };
export const BALL_R = 0.12;
export const RELEASE_H = 2.4;
/** Where the ball leaves the hands, relative to the shooter's feet. */
export const RELEASE_X = 0.28;
export const BOARD = { x: RIM.r + 0.15, bottom: 2.9, top: 3.97 };
const RIM_TUBE = 0.012;
const G = 9.81;
const DT = 1 / 240;
/** Frames per second of the recorded flight. */
export const FPS = 60;
const MIN_SPEED = 3;
const MAX_SPEED = 13;

export type BasketballAction = { type: 'shoot'; vx: number; vy: number };
export type ShotEvent = { t: number; kind: 'rim' | 'board' | 'net' | 'floor' };
export type Flight = {
  /** x, y pairs at 60 frames a second. */
  path: number[];
  made: boolean;
  swish: boolean;
  events: ShotEvent[];
  ms: number;
};

export type BasketballState = {
  players: number;
  /** Points for every ball each seat has shot, in order: 0, 1, or 2 for a money ball. */
  shots: number[][];
  turn: number;
  /** -1 for a tie. */
  winner?: number;
  /** How many balls have been shot in the whole game, so screens know when a new one lands. */
  count: number;
  last?: { seat: number; rack: number; ball: number; vx: number; vy: number; points: number; ms: number };
  seed: number;
};

export function createBasketball(players: number, seed: number): BasketballState {
  return { players, shots: Array.from({ length: players }, () => []), turn: 0, count: 0, seed };
}

export const isMoneyBall = (ball: number) => ball === BALLS - 1;
export const total = (shots: number[]) => shots.reduce((a, b) => a + b, 0);
/** The rack and ball a seat shoots next. */
export function nextBall(s: BasketballState, seat: number) {
  const n = s.shots[seat].length;
  return { rack: Math.floor(n / BALLS), ball: n % BALLS };
}
export const shooterX = (rack: number) => -RACK_DIST[Math.min(rack, RACKS - 1)];
export const releasePoint = (rack: number): [number, number] => [shooterX(rack) + RELEASE_X, RELEASE_H];

/** Keeps a shot's speed within what a person can throw, and upwards. */
function clampShot(vx: number, vy: number): [number, number] {
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return [5, 5];
  let x = vx;
  let y = Math.max(0.5, vy);
  const sp = Math.sqrt(x * x + y * y);
  const k = sp > MAX_SPEED ? MAX_SPEED / sp : sp < MIN_SPEED ? MIN_SPEED / sp : 1;
  x *= k;
  y *= k;
  return [x, y];
}

/** Bounces the ball off a point (an edge of the rim or the board) if it touches it. */
function bouncePoint(b: { x: number; y: number; vx: number; vy: number }, px: number, py: number, reach: number, e: number) {
  const dx = b.x - px;
  const dy = b.y - py;
  const d2 = dx * dx + dy * dy;
  if (d2 >= reach * reach || d2 === 0) return false;
  const d = Math.sqrt(d2);
  const nx = dx / d;
  const ny = dy / d;
  const vn = b.vx * nx + b.vy * ny;
  b.x = px + nx * reach;
  b.y = py + ny * reach;
  if (vn >= 0) return false;
  const tx = b.vx - vn * nx;
  const ty = b.vy - vn * ny;
  b.vx = tx * 0.82 - vn * e * nx;
  b.vy = ty * 0.82 - vn * e * ny;
  return true;
}

/** The ball's flight from the release point with this velocity. */
export function flight(rack: number, vx0: number, vy0: number): Flight {
  const [vx, vy] = clampShot(vx0, vy0);
  const [x0, y0] = releasePoint(rack);
  const b = { x: x0, y: y0, vx, vy };
  const path: number[] = [x0, y0];
  const events: ShotEvent[] = [];
  let made = false;
  let touched = false;
  let floors = 0;
  let endAt = 4.2;
  const perFrame = Math.round(1 / DT / FPS);
  for (let i = 1; i * DT < endAt; i++) {
    const t = i * DT;
    const px = b.x;
    const py = b.y;
    b.vy -= G * DT;
    b.x += b.vx * DT;
    b.y += b.vy * DT;
    // Through the hoop: the centre drops through the rim's height between its two edges.
    if (!made && py >= RIM.y && b.y < RIM.y && b.vy < 0 && b.x > -RIM.r + 0.02 && b.x < RIM.r - 0.02) {
      made = true;
      events.push({ t, kind: 'net' });
      // The net catches it.
      b.vx *= 0.25;
      b.vy *= 0.55;
      endAt = Math.min(endAt, t + 0.9);
    }
    // The rim, seen side-on, is two edges.
    if (!made || b.y > RIM.y - 0.3) {
      for (const ex of [-RIM.r, RIM.r]) {
        if (bouncePoint(b, ex, RIM.y, BALL_R + RIM_TUBE, 0.52)) {
          touched = true;
          if (!events.length || events[events.length - 1].kind !== 'rim' || t - events[events.length - 1].t > 0.08) events.push({ t, kind: 'rim' });
        }
      }
    }
    // The backboard's face, and its two corners.
    if (b.x + BALL_R > BOARD.x && px + BALL_R <= BOARD.x + 0.001 && b.y > BOARD.bottom && b.y < BOARD.top && b.vx > 0) {
      b.x = BOARD.x - BALL_R;
      b.vx = -b.vx * 0.62;
      b.vy *= 0.92;
      touched = true;
      events.push({ t, kind: 'board' });
    } else {
      for (const ey of [BOARD.bottom, BOARD.top]) if (bouncePoint(b, BOARD.x, ey, BALL_R, 0.6)) events.push({ t, kind: 'board' });
    }
    // The floor.
    if (b.y < BALL_R && b.vy < 0) {
      b.y = BALL_R;
      b.vy = -b.vy * 0.62;
      b.vx *= 0.8;
      floors++;
      events.push({ t, kind: 'floor' });
      if (!made && floors === 1) endAt = Math.min(endAt, t + 0.55);
    }
    if (b.x > 3 || b.x < -10) endAt = Math.min(endAt, t);
    if (i % perFrame === 0) path.push(b.x, b.y);
  }
  return { path, made, swish: made && !touched, events, ms: Math.round((path.length / 2 / FPS) * 1000) };
}

/** Your shot; the same state back when it isn't yours to take. */
export function shoot(s: BasketballState, seat: number, a: BasketballAction): BasketballState {
  if (s.winner !== undefined || seat !== s.turn || a.type !== 'shoot') return s;
  const { rack, ball } = nextBall(s, seat);
  if (rack >= RACKS) return s;
  const [vx, vy] = clampShot(a.vx, a.vy);
  const f = flight(rack, vx, vy);
  const points = f.made ? (isMoneyBall(ball) ? 2 : 1) : 0;
  const shots = s.shots.map((list, i) => (i === seat ? [...list, points] : list));
  let turn = s.turn;
  if (ball === BALLS - 1) turn = (s.turn + 1) % s.players;
  let winner: number | undefined;
  if (shots.every((l) => l.length >= RACKS * BALLS)) {
    const totals = shots.map(total);
    const best = Math.max(...totals);
    const leaders = totals.flatMap((t, i) => (t === best ? [i] : []));
    winner = leaders.length === 1 ? leaders[0] : -1;
  }
  return { ...s, shots, turn, winner, count: s.count + 1, last: { seat, rack, ball, vx, vy, points, ms: f.ms } };
}

/** The velocity that drops the ball through the middle of the rim at this launch steepness (vy/vx). */
export function perfectShot(rack: number, steep = 1.35, aimPast = 0.04): [number, number] {
  const [x0, y0] = releasePoint(rack);
  const X = aimPast - x0;
  const Y = RIM.y + 0.02 - y0;
  // y = steep·x − g·x²/(2·vx²)  →  vx² = g·X² / (2·(steep·X − Y))
  const vx = Math.sqrt((G * X * X) / (2 * (steep * X - Y)));
  return [vx, vx * steep];
}

/** The computer's shot: a good one, missed by a little that depends on how good it is. */
export function basketballBot(s: BasketballState, seat: number, skill = 0.5): BasketballAction {
  const { rack } = nextBall(s, seat);
  const [r1, s1] = nextRandom(s.seed + s.count * 7919 + seat);
  const [r2] = nextRandom(s1);
  const steep = 1.2 + r1 * 0.35;
  const [vx, vy] = perfectShot(rack, steep, 0.03);
  // Normal-ish error from two uniforms; better players spread less.
  const spread = 0.075 - skill * 0.06;
  const err = (r1 + r2 - 1) * spread * 1.7;
  return { type: 'shoot', vx: vx * (1 + err), vy: vy * (1 + err * 0.6) };
}

/** Turns the table so `seat` is seat 0. */
export function rotateBasketball(s: BasketballState, seat: number): BasketballState {
  const n = s.players;
  const rot = (i: number) => (i - seat + n) % n;
  const from = (i: number) => (i + seat) % n;
  return {
    ...s,
    seed: 0,
    shots: s.shots.map((_, i) => s.shots[from(i)]),
    turn: rot(s.turn),
    winner: s.winner === undefined || s.winner < 0 ? s.winner : rot(s.winner),
    last: s.last && { ...s.last, seat: rot(s.last.seat) },
  };
}

/** How long the last shot takes to watch, so the computer doesn't shoot over it. */
export const basketballReplayMs = (s: BasketballState) => (s.last?.ms ?? 0) + 900;

/** "1 pt", "7 pts". */
export const ptsLabel = (n: number) => `${n} ${n === 1 ? 'pt' : 'pts'}`;
