// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/bowling.ts) by scripts/sync-game-rules.mjs: don't edit here.
/**
 * Bowling: ten frames, standard scoring (strikes and spares carry the next balls, three balls
 * in the tenth after a strike or spare). Each turn is one whole frame; most points wins.
 *
 * The lane is worked out from above, in metres: x across it (0 is the middle, negative is
 * left as the bowler sees it), y down it from the foul line. A roll is where you let go, the
 * ball's velocity and how much spin you put on it. Like Basketball, everything is plain
 * arithmetic (no trig), so the phone, the server and everyone watching see the same pins fly.
 */
import { nextRandom } from "./rng.js";

export const FRAMES = 10;
export const LANE_HALF = 0.527;
export const HEAD_PIN_Y = 18.288;
export const PIN_SPACING = 0.3048;
const ROW = 0.26397;
export const PIN_R = 0.06;
export const BALL_R = 0.109;
const BALL_M = 7;
const PIN_M = 1.6;
/** A falling pin's top reaches past its belly, so it takes out neighbours a standing pin wouldn't touch. */
const FALL_REACH = 0.08;
/** Where the deck ends and pins drop into the pit. */
export const PIT_Y = HEAD_PIN_Y + 3 * ROW + 0.5;
/** The side walls (kickbacks) on each side of the pin deck, past the gutters. */
export const KICKBACK = 0.76;
/** The front of the lane is oiled: the ball only starts to hook past here. */
export const HOOK_FROM = 9;
const HOOK = 1.15;
const TOPPLE = 0.6;
const DT = 1 / 240;
/** Frames per second of the recorded roll. */
export const FPS = 30;
const MIN_SPEED = 5;
const MAX_SPEED = 10;
export const MAX_START = 0.42;
const MAX_ANGLE = 0.07;
/** Numbers in each recorded frame: the ball's x, y, then every pin's x, y. */
export const STRIDE = 22;

/** The ten pin spots, pin 1 first; pins 7 to 10 are the back row, left to right. */
export const PINS: [number, number][] = (() => {
  const out: [number, number][] = [];
  for (let r = 0; r < 4; r++) for (let i = 0; i <= r; i++) out.push([(i - r / 2) * PIN_SPACING, HEAD_PIN_Y + r * ROW]);
  return out;
})();
export const FULL_RACK = () => Array.from({ length: 10 }, () => true);

export type BowlingAction = { type: 'bowl'; x: number; vx: number; vy: number; spin: number };
export type PinFall = { /** Recorded frame it fell in, -1 if it stayed up. */ at: number; ux: number; uy: number };
export type Roll = {
  track: number[];
  frames: number;
  falls: PinFall[];
  /** Pins that were standing and went down. */
  down: boolean[];
  gutterMs: number | null;
  hitMs: number | null;
  ms: number;
};

export type BowlingState = {
  players: number;
  /** Pins knocked down by every ball each seat has rolled, in order. */
  rolls: number[][];
  /** The pins standing for the next ball. */
  standing: boolean[];
  turn: number;
  /** -1 for a tie. */
  winner?: number;
  count: number;
  last?: {
    seat: number;
    frame: number;
    ball: number;
    x: number;
    vx: number;
    vy: number;
    spin: number;
    standing: boolean[];
    knocked: number;
    mark: Mark;
    ms: number;
  };
  seed: number;
};

export function createBowling(players: number, seed: number): BowlingState {
  return { players, rolls: Array.from({ length: players }, () => []), standing: FULL_RACK(), turn: 0, count: 0, seed };
}

/** Keeps a roll within what a person can throw. */
export function clampRoll(a: BowlingAction): [x: number, vx: number, vy: number, spin: number] {
  const ok = (n: number, d: number) => (Number.isFinite(n) ? n : d);
  const x = Math.max(-MAX_START, Math.min(MAX_START, ok(a.x, 0)));
  let vy = Math.max(1, ok(a.vy, 8));
  let vx = Math.max(-MAX_ANGLE * vy, Math.min(MAX_ANGLE * vy, ok(a.vx, 0)));
  const sp = Math.sqrt(vx * vx + vy * vy);
  const k = sp > MAX_SPEED ? MAX_SPEED / sp : sp < MIN_SPEED ? MIN_SPEED / sp : 1;
  vx *= k;
  vy *= k;
  const spin = Math.max(-1, Math.min(1, ok(a.spin, 0)));
  return [x, vx, vy, spin];
}

type Body = { x: number; y: number; vx: number; vy: number; up: boolean; on: boolean; moving: boolean };

/** Bumps two bodies apart along the line between them; returns the closing speed, 0 if they weren't closing. */
function bump(a: Body, ma: number, b: Body, mb: number, reach: number, e: number) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d2 = dx * dx + dy * dy;
  if (d2 >= reach * reach || d2 === 0) return 0;
  const d = Math.sqrt(d2);
  const nx = dx / d;
  const ny = dy / d;
  // Push them apart, the lighter one further.
  const over = reach - d;
  const wa = mb / (ma + mb);
  a.x -= nx * over * wa;
  a.y -= ny * over * wa;
  b.x += nx * over * (1 - wa);
  b.y += ny * over * (1 - wa);
  const vn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
  if (vn >= 0) return 0;
  const j = (-(1 + e) * vn) / (1 / ma + 1 / mb);
  a.vx -= (j / ma) * nx;
  a.vy -= (j / ma) * ny;
  b.vx += (j / mb) * nx;
  b.vy += (j / mb) * ny;
  return -vn;
}

/** What happens to the pins standing when you roll this ball. */
export function roll(standing: boolean[], a: BowlingAction): Roll {
  const [x0, vx0, vy0, spin] = clampRoll(a);
  const ball: Body = { x: x0, y: 0, vx: vx0, vy: vy0, up: true, on: true, moving: true };
  const pins: Body[] = PINS.map(([x, y], i) => ({ x, y, vx: 0, vy: 0, up: !!standing[i], on: !!standing[i], moving: false }));
  const falls: PinFall[] = pins.map(() => ({ at: -1, ux: 0, uy: 1 }));
  const track: number[] = [];
  const perFrame = Math.round(1 / DT / FPS);
  let gutter = false;
  let gutterMs: number | null = null;
  let hitMs: number | null = null;
  let frames = 0;
  let settleAt = 6;
  const record = () => {
    track.push(ball.x, ball.y);
    for (const p of pins) track.push(p.x, p.y);
    frames++;
  };
  const topple = (i: number, t: number) => {
    const p = pins[i];
    if (!p.up) return;
    p.up = false;
    p.moving = true;
    const sp = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
    falls[i] = { at: frames, ux: sp > 0 ? p.vx / sp : 0, uy: sp > 0 ? p.vy / sp : 1 };
    if (hitMs === null) hitMs = Math.round(t * 1000);
  };
  record();
  for (let i = 1; i * DT < settleAt; i++) {
    const t = i * DT;
    // The ball: straight on the oil, then it grips and hooks.
    if (ball.on) {
      if (!gutter && ball.y > HOOK_FROM && ball.y < HEAD_PIN_Y) ball.vx += spin * HOOK * DT;
      if (ball.vy < 0.8) ball.vy = 0.8;
      ball.x += ball.vx * DT;
      ball.y += ball.vy * DT;
      if (!gutter && (ball.x > LANE_HALF || ball.x < -LANE_HALF) && ball.y < HEAD_PIN_Y - 0.2) {
        gutter = true;
        gutterMs = Math.round(t * 1000);
        ball.x = ball.x > 0 ? LANE_HALF + 0.08 : -LANE_HALF - 0.08;
        ball.vx = 0;
      }
      if (ball.x > KICKBACK - BALL_R || ball.x < -KICKBACK + BALL_R) {
        ball.x = ball.x > 0 ? KICKBACK - BALL_R : -KICKBACK + BALL_R;
        ball.vx = -ball.vx * 0.4;
      }
      if (ball.y > PIT_Y + 0.4) {
        ball.on = false;
        settleAt = Math.min(settleAt, t + 1.4);
      }
    }
    // The ball through the pins.
    if (ball.on && !gutter) {
      for (let k = 0; k < 10; k++) {
        const p = pins[k];
        if (!p.on) continue;
        const hit = bump(ball, BALL_M, p, PIN_M, BALL_R + PIN_R, 0.7);
        if (p.up) {
          if (hit > TOPPLE) topple(k, t);
          else if (hit > 0) {
            p.vx = 0;
            p.vy = 0;
          }
        }
      }
    }
    // Pins into pins.
    for (let k = 0; k < 10; k++) {
      const p = pins[k];
      if (!p.on) continue;
      for (let m = k + 1; m < 10; m++) {
        const q = pins[m];
        if (!q.on || (!p.moving && !q.moving)) continue;
        const reach = p.up || q.up ? FALL_REACH + PIN_R : PIN_R * 2;
        const hit = bump(p, PIN_M, q, PIN_M, reach, 0.55);
        if (hit <= 0) continue;
        for (const [n, b] of [
          [k, p],
          [m, q],
        ] as const) {
          if (!b.up) continue;
          if (hit > TOPPLE) topple(n, t);
          else {
            b.vx = 0;
            b.vy = 0;
          }
        }
      }
    }
    // Fallen pins slide, bounce off the side walls, drop into the pit.
    let anyMoving = false;
    for (const p of pins) {
      if (!p.on || !p.moving) continue;
      p.x += p.vx * DT;
      p.y += p.vy * DT;
      const sp = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
      const slow = sp - 8 * DT;
      if (slow <= 0.04) {
        p.vx = 0;
        p.vy = 0;
        p.moving = false;
      } else {
        p.vx *= slow / sp;
        p.vy *= slow / sp;
        anyMoving = true;
      }
      if (p.x > KICKBACK - PIN_R || p.x < -KICKBACK + PIN_R) {
        p.x = p.x > 0 ? KICKBACK - PIN_R : -KICKBACK + PIN_R;
        p.vx = -p.vx * 0.5;
      }
      if (p.y > PIT_Y) {
        p.on = false;
        p.moving = false;
      }
    }
    if (!ball.on && !anyMoving) settleAt = Math.min(settleAt, t + 0.25);
    if (i % perFrame === 0) record();
  }
  const down = pins.map((p, i) => !!standing[i] && !p.up);
  return { track, frames, falls, down, gutterMs, hitMs, ms: Math.round((frames / FPS) * 1000) };
}

/** The balls of each frame, from a seat's rolls. */
export function framesOf(rolls: number[]): number[][] {
  const out: number[][] = [];
  let i = 0;
  while (i < rolls.length && out.length < FRAMES) {
    if (out.length === FRAMES - 1) {
      out.push(rolls.slice(i, i + 3));
      break;
    }
    if (rolls[i] === 10) {
      out.push([10]);
      i++;
    } else {
      out.push(rolls.slice(i, i + 2));
      i += 2;
    }
  }
  return out;
}

const tenthDone = (f: number[]) => f.length === 3 || (f.length === 2 && f[0] + f[1] < 10);
const frameDone = (f: number[], index: number) => (index < FRAMES - 1 ? f[0] === 10 || f.length === 2 : tenthDone(f));

/** Every frame this seat has finished bowling. */
export function seatDone(rolls: number[]) {
  const f = framesOf(rolls);
  return f.length === FRAMES && tenthDone(f[FRAMES - 1]);
}

/** The frame and ball a seat bowls next (both from 0). */
export function nextRoll(rolls: number[]) {
  const f = framesOf(rolls);
  if (!f.length) return { frame: 0, ball: 0 };
  const last = f.length - 1;
  if (frameDone(f[last], last)) return { frame: Math.min(FRAMES - 1, f.length), ball: f.length >= FRAMES ? 3 : 0 };
  return { frame: last, ball: f[last].length };
}

/** The running score after each frame; null where a frame can't be scored yet. */
export function scoreFrames(rolls: number[]): (number | null)[] {
  const out: (number | null)[] = [];
  let total = 0;
  let i = 0;
  let open = true;
  for (let f = 0; f < FRAMES; f++) {
    if (!open || i >= rolls.length) {
      open = false;
      out.push(null);
      continue;
    }
    const a = rolls[i];
    const b = rolls[i + 1];
    const c = rolls[i + 2];
    if (f === FRAMES - 1) {
      const tenth = rolls.slice(i, i + 3);
      if (!tenthDone(tenth)) {
        open = false;
        out.push(null);
        continue;
      }
      total += tenth.reduce((x, y) => x + y, 0);
    } else if (a === 10) {
      if (b === undefined || c === undefined) {
        open = false;
        out.push(null);
        continue;
      }
      total += 10 + b + c;
      i += 1;
    } else {
      if (b === undefined || (a + b === 10 && c === undefined)) {
        open = false;
        out.push(null);
        continue;
      }
      total += a + b === 10 ? 10 + c : a + b;
      i += 2;
    }
    out.push(total);
  }
  return out;
}

/** The score so far, counting balls still waiting on their bonus at face value. */
export function scoreNow(rolls: number[]) {
  const done = scoreFrames(rolls).filter((x): x is number => x !== null);
  const base = done.length ? done[done.length - 1] : 0;
  const f = framesOf(rolls);
  let rest = 0;
  for (let k = done.length; k < f.length; k++) rest += f[k].reduce((x, y) => x + y, 0);
  return base + rest;
}

/** How each ball shows on a score sheet: X, /, - or the pins. */
export function marks(frame: number[], index: number): string[] {
  return frame.map((n, b) => {
    if (n === 10 && (b === 0 || index === FRAMES - 1) && (b === 0 || frame[b - 1] === 10 || (b === 2 && frame[0] + frame[1] === 10))) return 'X';
    const prev = frame[b - 1];
    const fresh = b === 0 || (index === FRAMES - 1 && (prev === 10 || (b === 2 && frame[0] + frame[1] === 10)));
    if (!fresh && prev + n === 10) return '/';
    return n === 0 ? '-' : String(n);
  });
}

export type Mark = 'strike' | 'spare' | 'gutter' | null;
/** A strike, a spare, a gutter ball, or just some pins. */
export function markOf(before: boolean[], r: Roll): Mark {
  const cleared = before.every((up, i) => !up || r.down[i]);
  if (cleared) return before.every(Boolean) ? 'strike' : 'spare';
  return r.gutterMs !== null && !r.down.some(Boolean) ? 'gutter' : null;
}

/** Your ball; the same state back when it isn't yours to bowl. */
export function bowl(s: BowlingState, seat: number, a: BowlingAction): BowlingState {
  if (s.winner !== undefined || seat !== s.turn || a.type !== 'bowl' || seatDone(s.rolls[seat])) return s;
  const [x, vx, vy, spin] = clampRoll(a);
  const at = nextRoll(s.rolls[seat]);
  const r = roll(s.standing, { type: 'bowl', x, vx, vy, spin });
  const knocked = r.down.filter(Boolean).length;
  const mine = [...s.rolls[seat], knocked];
  const rolls = s.rolls.map((l, i) => (i === seat ? mine : l));
  const f = framesOf(mine);
  const index = f.length - 1;
  const after = s.standing.map((up, i) => up && !r.down[i]);
  const cleared = after.every((up) => !up);
  const mark = markOf(s.standing, r);
  let turn = s.turn;
  let standing = after;
  if (frameDone(f[index], index)) {
    turn = (s.turn + 1) % s.players;
    standing = FULL_RACK();
  } else if (cleared) standing = FULL_RACK();
  let winner: number | undefined;
  if (rolls.every(seatDone)) {
    const totals = rolls.map(scoreNow);
    const best = Math.max(...totals);
    const leaders = totals.flatMap((t, i) => (t === best ? [i] : []));
    winner = leaders.length === 1 ? leaders[0] : -1;
  }
  return {
    ...s,
    rolls,
    standing,
    turn,
    winner,
    count: s.count + 1,
    last: { seat, frame: at.frame, ball: at.ball, x, vx, vy, spin, standing: s.standing, knocked, mark, ms: r.ms },
  };
}

/** The roll that sends a ball from x to cross the head pin's row at `tx`, with this spin and speed. */
export function aimAt(x: number, tx: number, spin: number, speed: number): BowlingAction {
  const tHook = (HEAD_PIN_Y - HOOK_FROM) / speed;
  const drift = 0.5 * spin * HOOK * tHook * tHook;
  const vx = (tx - x - drift) / (HEAD_PIN_Y / speed);
  return { type: 'bowl', x, vx, vy: speed, spin };
}

/** The computer's ball: it pictures a few rolls, picks the best, then lets go a little off. */
export function bowlingBot(s: BowlingState, seat: number, skill = 0.5): BowlingAction {
  let seed = s.seed + s.count * 7919 + seat * 31;
  const r = () => {
    const [v, n] = nextRandom(seed);
    seed = n;
    return v;
  };
  const up = PINS.flatMap(([px], i) => (s.standing[i] ? [px] : []));
  const tries = 6 + Math.round(skill * 30);
  let best: BowlingAction = aimAt(0.2, 0.06, -0.5, 8);
  let bestN = -1;
  // The pockets either side of the head pin first, then a look around.
  const known = [aimAt(0.25, 0.06, -0.5, 8), aimAt(-0.25, -0.06, 0.5, 8), aimAt(0.1, 0.07, -0.3, 8.5)];
  for (let k = 0; k < tries + known.length; k++) {
    const x = (r() - 0.5) * 0.7;
    const spin = (r() - 0.5) * 1.4;
    const speed = 7 + r() * 2;
    const tx = (up.length ? up[Math.floor(r() * up.length)] : 0) + (r() - 0.5) * 0.2;
    const a = k < known.length ? known[k] : aimAt(x, tx, spin, speed);
    const n = roll(s.standing, a).down.filter(Boolean).length;
    if (n > bestN) {
      bestN = n;
      best = a;
    }
  }
  // Nobody lets go perfectly; the better the bowler, the closer.
  const err = (r() + r() - 1) * (0.012 + 0.1 * (1 - skill) * (1 - skill));
  const spinErr = (r() + r() - 1) * (0.3 - skill * 0.22);
  return { ...best, vx: best.vx + err * 0.6, spin: best.spin + spinErr };
}

/** Turns the lanes so `seat` is seat 0. */
export function rotateBowling(s: BowlingState, seat: number): BowlingState {
  const n = s.players;
  const rot = (i: number) => (i - seat + n) % n;
  const from = (i: number) => (i + seat) % n;
  return {
    ...s,
    seed: 0,
    rolls: s.rolls.map((_, i) => s.rolls[from(i)]),
    turn: rot(s.turn),
    winner: s.winner === undefined || s.winner < 0 ? s.winner : rot(s.winner),
    last: s.last && { ...s.last, seat: rot(s.last.seat) },
  };
}

/** How long the last ball takes to watch. */
export const bowlingReplayMs = (s: BowlingState) => (s.last?.ms ?? 0) + 1400;
