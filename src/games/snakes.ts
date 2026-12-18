// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/snakes.ts) by scripts/sync-game-rules.mjs: don't edit here.
/**
 * Snakes & Ladders, UI-free. Squares run 1–100; everyone starts off the
 * board at 0. Roll and move; land on the foot of a ladder to climb it, on a
 * snake's head to slide down. You must land on 100 exactly (a roll that
 * goes past it is lost), and a 6 rolls again.
 *
 * Our own board layout, not a copy of any boxed edition. Dice come from the
 * seed in the state, so the server can own them later.
 */
import { nextRandom } from "./rng.js";

export const FINISH = 100;

/** Foot → top. */
export const ladders: Record<number, number> = { 3: 22, 8: 30, 28: 55, 36: 44, 51: 67, 58: 77, 71: 92, 80: 99 };
/** Head → tail. */
export const snakes: Record<number, number> = { 17: 4, 32: 10, 48: 26, 62: 18, 64: 43, 88: 24, 95: 56, 97: 78 };

export type SnakesEvent =
  | { kind: 'roll'; seat: number; value: number }
  | { kind: 'move'; seat: number; from: number; to: number }
  | { kind: 'ladder'; seat: number; from: number; to: number }
  | { kind: 'snake'; seat: number; from: number; to: number }
  | { kind: 'overshoot'; seat: number; need: number };

export type SnakesState = {
  positions: number[];
  turn: number;
  winner?: number;
  seed: number;
  events: SnakesEvent[];
};

export function createSnakes(players: number, seed: number): SnakesState {
  return { positions: Array(players).fill(0), turn: 0, seed, events: [] };
}

export function rollSnakes(s: SnakesState, seat: number): SnakesState {
  if (s.winner !== undefined || s.turn !== seat) return s;
  const [r, seed] = nextRandom(s.seed);
  const value = 1 + Math.floor(r * 6);
  const from = s.positions[seat];
  const events: SnakesEvent[] = [...s.events, { kind: 'roll', seat, value }];
  const nextTurn = value === 6 ? seat : (seat + 1) % s.positions.length;

  if (from + value > FINISH) {
    events.push({ kind: 'overshoot', seat, need: FINISH - from });
    return { ...s, seed, turn: nextTurn, events };
  }

  let to = from + value;
  events.push({ kind: 'move', seat, from, to });
  if (ladders[to]) {
    events.push({ kind: 'ladder', seat, from: to, to: ladders[to] });
    to = ladders[to];
  } else if (snakes[to]) {
    events.push({ kind: 'snake', seat, from: to, to: snakes[to] });
    to = snakes[to];
  }
  const positions = s.positions.map((p, i) => (i === seat ? to : p));
  if (to === FINISH) return { ...s, seed, positions, winner: seat, events };
  return { ...s, seed, positions, turn: nextTurn, events };
}

/**
 * Grid cell for a square on a 10 × 10 board drawn top-down: square 1 is
 * bottom-left, rows snake back and forth, and 100 is top-left.
 */
export function squareCell(square: number): [col: number, row: number] {
  const i = square - 1;
  const rowFromBottom = Math.floor(i / 10);
  const inRow = i % 10;
  const col = rowFromBottom % 2 === 0 ? inRow : 9 - inRow;
  return [col, 9 - rowFromBottom];
}

/* ---------- online ---------- */

/** The computer (or a player who went quiet) just rolls: there's nothing else to choose. */
export const snakesBot = (): { type: 'roll' } => ({ type: 'roll' });

/** The table as one player sees it: they're seat 0, and the dice seed stays on the server. */
export function rotateSnakes(s: SnakesState, seat: number): SnakesState {
  const n = s.positions.length;
  const rot = (i: number) => (i - seat + n) % n;
  const from = (i: number) => (i + seat) % n;
  return {
    ...s,
    seed: 0,
    positions: s.positions.map((_, i) => s.positions[from(i)]),
    turn: rot(s.turn),
    winner: s.winner === undefined ? undefined : rot(s.winner),
    events: s.events.map((e) => ({ ...e, seat: rot(e.seat) })),
  };
}

/** How long the last roll takes to play out on screen: the hops, then any ladder or snake. */
export function snakesReplayMs(s: SnakesState) {
  let i = s.events.length - 1;
  while (i >= 0 && s.events[i].kind !== 'roll') i--;
  let ms = 600;
  for (const e of s.events.slice(i + 1)) {
    if (e.kind === 'move') ms += (e.to - e.from) * 140;
    if (e.kind === 'ladder' || e.kind === 'snake') ms += 450;
  }
  return ms;
}
