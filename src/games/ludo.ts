// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/ludo.ts): the server runs the same rules for online matches. Keep them in step.
/**
 * Ludo rules, UI-free. Each token's position is its progress from its own
 * start square:
 *   -1      in the base (yard)
 *   0..50   on the shared track (51 squares from start to the turn-off)
 *   51..55  in its home column
 *   56      home (finished)
 *
 * Rules: roll a 6 to bring a token out; exact roll to get home; landing on
 * an opponent's token (not on a safe square) sends it back to base. A 6, a
 * capture or getting a token home earns another roll; three 6s in a row lose
 * the turn. First to bring all four tokens home wins.
 *
 * Dice come from the seed in the state, so the server can own them later.
 */
import { nextRandom } from "./rng.js";

export type Color = 'red' | 'green' | 'yellow' | 'blue';
export const TRACK = 52;
export const LAST_MAIN = 50;
export const HOME = 56;
/** Where each colour joins the shared track (index on the 52-square loop). */
export const startIndex: Record<Color, number> = { red: 0, green: 13, yellow: 26, blue: 39 };
/** Start squares and the star square eight steps after each are safe. */
export const safeSquares = new Set(Object.values(startIndex).flatMap((s) => [s, (s + 8) % TRACK]));

export type LudoEvent =
  | { kind: 'roll'; seat: number; value: number }
  | { kind: 'move'; seat: number; token: number; from: number; to: number }
  | { kind: 'capture'; seat: number; victim: number; token: number }
  | { kind: 'home'; seat: number; token: number }
  | { kind: 'no-move'; seat: number }
  | { kind: 'three-sixes'; seat: number };

export type LudoState = {
  colors: Color[];
  tokens: number[][];
  turn: number;
  /** The roll waiting to be used. */
  dice?: number;
  sixes: number;
  winner?: number;
  seed: number;
  events: LudoEvent[];
};

export type LudoAction = { type: 'roll' } | { type: 'move'; token: number };

export function createLudo(colors: Color[], seed: number): LudoState {
  return { colors, tokens: colors.map(() => [-1, -1, -1, -1]), turn: 0, sixes: 0, seed, events: [] };
}

/** Square on the shared loop, or null when the token is in base, its home column or home. */
export function trackSquare(color: Color, progress: number) {
  if (progress < 0 || progress > LAST_MAIN) return null;
  return (startIndex[color] + progress) % TRACK;
}

export function movableTokens(s: LudoState, seat = s.turn): number[] {
  if (s.dice === undefined) return [];
  const d = s.dice;
  return s.tokens[seat].flatMap((p, i) => ((p === -1 && d === 6) || (p >= 0 && p + d <= HOME) ? [i] : []));
}

const nextSeat = (s: LudoState, seat: number) => (seat + 1) % s.colors.length;

export function applyLudo(s: LudoState, seat: number, action: LudoAction): LudoState {
  if (s.winner !== undefined || s.turn !== seat) return s;

  if (action.type === 'roll') {
    if (s.dice !== undefined) return s;
    const [r, seed] = nextRandom(s.seed);
    const value = 1 + Math.floor(r * 6);
    const sixes = value === 6 ? s.sixes + 1 : 0;
    const events: LudoEvent[] = [...s.events, { kind: 'roll', seat, value }];
    if (sixes === 3) {
      return { ...s, seed, dice: undefined, sixes: 0, turn: nextSeat(s, seat), events: [...events, { kind: 'three-sixes', seat }] };
    }
    const rolled = { ...s, seed, dice: value, sixes, events };
    if (!movableTokens(rolled, seat).length) {
      return { ...rolled, dice: undefined, sixes: 0, turn: nextSeat(s, seat), events: [...events, { kind: 'no-move', seat }] };
    }
    return rolled;
  }

  if (s.dice === undefined || !movableTokens(s, seat).includes(action.token)) return s;
  const d = s.dice;
  const color = s.colors[seat];
  const from = s.tokens[seat][action.token];
  const to = from === -1 ? 0 : from + d;
  const events: LudoEvent[] = [...s.events, { kind: 'move', seat, token: action.token, from, to }];
  let tokens = s.tokens.map((t, i) => (i === seat ? t.map((p, k) => (k === action.token ? to : p)) : t));

  let captured = false;
  const square = trackSquare(color, to);
  if (square !== null && !safeSquares.has(square)) {
    tokens = tokens.map((t, other) => {
      if (other === seat) return t;
      return t.map((p, k) => {
        if (trackSquare(s.colors[other], p) === square) {
          captured = true;
          events.push({ kind: 'capture', seat, victim: other, token: k });
          return -1;
        }
        return p;
      });
    });
  }
  if (to === HOME) events.push({ kind: 'home', seat, token: action.token });

  if (tokens[seat].every((p) => p === HOME)) return { ...s, tokens, dice: undefined, winner: seat, events };
  const again = d === 6 || captured || to === HOME;
  return { ...s, tokens, dice: undefined, sixes: again ? s.sixes : 0, turn: again ? seat : nextSeat(s, seat), events };
}

/**
 * The computer's choice. Captures first, then getting home, leaving base,
 * reaching safety and running from danger; it avoids stopping right in
 * front of an opponent.
 */
export function ludoBot(s: LudoState, seat: number): LudoAction {
  if (s.dice === undefined) return { type: 'roll' };
  const options = movableTokens(s, seat);
  const color = s.colors[seat];
  const d = s.dice;

  const threatened = (square: number | null) => {
    if (square === null || safeSquares.has(square)) return false;
    return s.tokens.some((t, other) =>
      other !== seat &&
      t.some((p) => {
        const from = trackSquare(s.colors[other], p);
        if (from === null) return false;
        const gap = (square - from + TRACK) % TRACK;
        return gap >= 1 && gap <= 6;
      }),
    );
  };

  const score = (token: number) => {
    const from = s.tokens[seat][token];
    const to = from === -1 ? 0 : from + d;
    const square = trackSquare(color, to);
    let v = to / 10;
    if (square !== null && !safeSquares.has(square) && s.tokens.some((t, o) => o !== seat && t.some((p) => trackSquare(s.colors[o], p) === square))) v += 50;
    if (to === HOME) v += 40;
    if (from === -1) v += 30;
    if (to > LAST_MAIN && from <= LAST_MAIN) v += 20;
    if (square !== null && safeSquares.has(square)) v += 10;
    if (threatened(trackSquare(color, from))) v += 15;
    if (threatened(square)) v -= 12;
    return v;
  };
  const best = [...options].sort((a, b) => score(b) - score(a))[0];
  return { type: 'move', token: best };
}
