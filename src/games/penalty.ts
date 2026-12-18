// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/penalty.ts) by scripts/sync-game-rules.mjs: don't edit here.
import { nextRandom } from "./rng.js";

/*
 * Penalty shootout rules, UI-free, for two people online (the screen uses the same numbers
 * against the computer). Five kicks each, then sudden death. A kick is taken in two turns:
 * the taker aims and strikes (the keeper can't see where), then the keeper dives (or stands
 * still) and the server says what happened. Then the keeper takes the next kick.
 */

export const ROUNDS = 5;
/** How far a diving keeper reaches, in goal widths. */
export const REACH = 0.19;
/** The green part of the power bar. */
export const SWEET: [number, number] = [0.5, 0.85];
/** The goal's height over its width, to measure reach in a round circle. */
export const GOAL_ASPECT = 0.34;

export type Point = { u: number; v: number };
export type Outcome = 'goal' | 'saved' | 'post' | 'over' | 'wide';

export const onTarget = (p: Point) => p.u >= 0 && p.u <= 1 && p.v >= 0 && p.v <= 1;
/** Right on the frame: off the post or the bar. */
export const onFrame = (p: Point) => onTarget(p) && (p.u < 0.025 || p.u > 0.975 || p.v < 0.03);
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** Where a strike goes: off the aim the further the power is from the green, and up when it's too much. */
export function strikeTo(aim: Point, power: number, random: number): Point {
  const off = power < SWEET[0] ? SWEET[0] - power : power > SWEET[1] ? power - SWEET[1] : 0;
  const angle = random * Math.PI * 2;
  return { u: aim.u + Math.cos(angle) * off * 0.7, v: aim.v + Math.sin(angle) * off * 0.7 - (power > SWEET[1] ? (power - SWEET[1]) * 3 : 0) };
}

/** What happens to a shot against a keeper who dived (or stood still, `dive` null). */
export function outcomeOf(to: Point, dive: Point | null, weak: boolean): Outcome {
  if (onFrame(to)) return 'post';
  if (!onTarget(to)) return to.v < 0 ? 'over' : 'wide';
  const reach = weak ? REACH * 1.6 : REACH;
  // Standing still in the middle saves a shot down the middle.
  const saved = dive ? Math.hypot(to.u - dive.u, (to.v - dive.v) * GOAL_ASPECT) < reach : Math.abs(to.u - 0.5) < 0.12 && to.v > 0.25;
  return saved ? 'saved' : 'goal';
}

/** The winner once one side can't catch up (a: who kicked first), or null while it's open. */
export function decided(a: boolean[], b: boolean[]): 0 | 1 | null {
  const ga = a.filter(Boolean).length;
  const gb = b.filter(Boolean).length;
  if (a.length <= ROUNDS && b.length <= ROUNDS) {
    if (ga + (ROUNDS - a.length) < gb) return 1;
    if (gb + (ROUNDS - b.length) < ga) return 0;
    if (a.length < ROUNDS || b.length < ROUNDS) return null;
  }
  if (a.length === b.length && ga !== gb) return ga > gb ? 0 : 1;
  return null;
}

/* ---------- online ---------- */

export type PenaltyKick = { n: number; shooter: number; aim: Point; to: Point; dive: Point | null; outcome: Outcome };
export type PenaltyState = {
  /** Each seat's kicks so far: true for a goal. Seat 0 kicked first. */
  kicks: boolean[][];
  /** Whose turn: the taker to shoot, or the keeper to dive. */
  turn: number;
  phase: 'shoot' | 'keep';
  shooter: number;
  /** The kick on its way, till the keeper dives. Only the taker sees it. */
  pending?: { aim: Point; to: Point; weak: boolean } | null;
  /** In a view: a kick's been struck and the keeper has to dive (where it's going stays hidden). */
  struck?: boolean;
  /** The kick that just happened, to play back. */
  last?: PenaltyKick;
  seed: number;
  winner?: number;
  players: number;
  /** Kicks taken, for playing each back once. */
  count: number;
};

export type PenaltyAction = { type: 'kick'; u: number; v: number; p: number } | { type: 'dive'; u?: number; v?: number };

export const createPenalty = (seed: number): PenaltyState => ({ kicks: [[], []], turn: 0, phase: 'shoot', shooter: 0, seed, players: 2, count: 0 });

export function penaltyAction(s: PenaltyState, seat: number, a: PenaltyAction): PenaltyState {
  if (s.winner !== undefined || s.turn !== seat) return s;
  if (a.type === 'kick') {
    if (s.phase !== 'shoot' || ![a.u, a.v, a.p].every(Number.isFinite)) return s;
    const aim = { u: clamp(a.u, 0.02, 0.98), v: clamp(a.v, 0.04, 0.96) };
    const power = clamp(a.p, 0, 1);
    const [r, seed] = nextRandom(s.seed);
    return { ...s, seed, phase: 'keep', turn: 1 - seat, pending: { aim, to: strikeTo(aim, power, r), weak: power < 0.3 } };
  }
  if (s.phase !== 'keep' || !s.pending) return s;
  const dive = Number.isFinite(a.u) && Number.isFinite(a.v) ? { u: clamp(a.u!, 0, 1), v: clamp(a.v!, 0, 1) } : null;
  const outcome = outcomeOf(s.pending.to, dive, s.pending.weak);
  const kicks = s.kicks.map((k, i) => (i === s.shooter ? [...k, outcome === 'goal'] : k));
  const last: PenaltyKick = { n: s.count + 1, shooter: s.shooter, aim: s.pending.aim, to: s.pending.to, dive, outcome };
  const w = decided(kicks[0], kicks[1]);
  // The keeper takes the next kick.
  const next = 1 - s.shooter;
  return { ...s, kicks, last, count: s.count + 1, pending: null, phase: 'shoot', shooter: next, turn: next, ...(w === null ? {} : { winner: w }) };
}

/** The computer (or a player who went quiet): goes for a spot, or guesses where to dive. */
export function penaltyBot(s: PenaltyState): PenaltyAction {
  if (s.phase === 'keep') {
    if (Math.random() < 0.2) return { type: 'dive' };
    return { type: 'dive', u: [0.18, 0.5, 0.82][Math.floor(Math.random() * 3)], v: Math.random() < 0.5 ? 0.35 : 0.72 };
  }
  const corner = Math.random() < 0.5;
  const u = corner ? (Math.random() < 0.5 ? 0.06 + Math.random() * 0.14 : 0.8 + Math.random() * 0.14) : 0.25 + Math.random() * 0.5;
  const v = corner ? 0.12 + Math.random() * 0.75 : 0.3 + Math.random() * 0.6;
  const p = Math.random() < 0.88 ? SWEET[0] + 0.04 + Math.random() * (SWEET[1] - SWEET[0] - 0.08) : Math.random() < 0.5 ? 0.97 : 0.2;
  return { type: 'kick', u, v, p };
}

/** One player's view: they're seat 0, and the keeper can't see where the kick is going. */
export function rotatePenalty(s: PenaltyState, seat: number): PenaltyState {
  const rot = (i: number) => (i - seat + 2) % 2;
  const mine = s.pending && s.shooter === seat ? s.pending : null;
  return {
    ...s,
    seed: 0,
    kicks: seat === 0 ? s.kicks : [s.kicks[1], s.kicks[0]],
    turn: rot(s.turn),
    shooter: rot(s.shooter),
    winner: s.winner === undefined || s.winner < 0 ? s.winner : rot(s.winner),
    pending: mine,
    struck: !!s.pending,
    last: s.last && { ...s.last, shooter: rot(s.last.shooter) },
  };
}

/** A kick that's just been decided takes a few seconds to play out: run-up, flight, the crowd. */
export const penaltyReplayMs = (s: PenaltyState) => (s.phase === 'shoot' && s.last ? 4300 : 0);
