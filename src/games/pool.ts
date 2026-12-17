// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/pool.ts) by scripts/sync-game-rules.mjs: don't edit here.
/**
 * Pool, 8-ball, one against one. Break from behind the head string; the table is open until
 * someone pots a ball after the break, which gives them that group (solids 1–7 or stripes
 * 9–15). Pot your group, then the 8. Your turn goes on while you pot your own balls. A foul
 * (the cue ball potted, nothing hit, or the wrong ball hit first) gives the other player the
 * cue ball in hand anywhere. Potting the 8 early, or with a foul, loses; the 8 on the break is
 * put back on its spot.
 *
 * The table is seen from above in metres, portrait: x across (0 to W), y up the table from the
 * head rail (0) to the foot rail (L). Everything is plain arithmetic (no trig), so the phone,
 * the server and everyone watching see the same balls roll.
 */
import { nextRandom } from "./rng.js";

export const W = 0.99;
export const L = 1.98;
export const R = 0.0286;
/** Behind this line is the kitchen, where the break is taken from. */
export const HEAD = L / 4;
export const FOOT_SPOT: Pt = [W / 2, (L * 3) / 4];
export const POCKETS: { at: Pt; r: number }[] = [
  { at: [0, 0], r: 0.072 },
  { at: [W, 0], r: 0.072 },
  { at: [0, L / 2], r: 0.062 },
  { at: [W, L / 2], r: 0.062 },
  { at: [0, L], r: 0.072 },
  { at: [W, L], r: 0.072 },
];
export const MAX_SPEED = 6.8;
const ROLL = 0.26;
const DRAG = 0.16;
const BALL_E = 0.95;
const CUSHION_E = 0.74;
const DT = 1 / 480;
/** Frames per second of the recorded shot. */
export const FPS = 60;

export type Pt = [number, number];
export type Group = 'solids' | 'stripes';
export type PoolAction = { type: 'cue'; vx: number; vy: number; x?: number; y?: number };
export type PoolEvent = { t: number; kind: 'clack' | 'rail' | 'pocket'; ball?: number; power: number };
export type PoolShot = {
  /** Every ball's x, y at 60 frames a second (32 numbers a frame). */
  track: number[];
  frames: number;
  /** The frame each ball dropped, -1 if it didn't. */
  pottedAt: number[];
  /** Balls potted, in the order they dropped. */
  potted: number[];
  /** The first ball the cue ball touched, -1 for none. */
  first: number;
  events: PoolEvent[];
  end: (Pt | null)[];
  ms: number;
};

export type PoolState = {
  players: number;
  /** Ball 0 is the cue ball; null once potted. */
  balls: (Pt | null)[];
  turn: number;
  /** The seat that has solids; null while the table is open. */
  solids: number | null;
  /** The shooter may put the cue ball anywhere (behind the head string for the break). */
  inHand: boolean;
  breakShot: boolean;
  /** -1 for a tie (never in 8-ball, but kept for the shared shape). */
  winner?: number;
  count: number;
  last?: {
    seat: number;
    balls: (Pt | null)[];
    cue: Pt;
    vx: number;
    vy: number;
    potted: number[];
    foul: string | null;
    /** What the shot decided: the shooter's group (Solids or Stripes), a re-spotted 8, the end. */
    note: string | null;
    ms: number;
  };
  seed: number;
};

export const isSolid = (b: number) => b >= 1 && b <= 7;
export const isStripe = (b: number) => b >= 9 && b <= 15;
export const groupOf = (s: PoolState, seat: number): Group | null => (s.solids === null ? null : s.solids === seat ? 'solids' : 'stripes');
const inGroup = (g: Group, b: number) => (g === 'solids' ? isSolid(b) : isStripe(b));
/** Balls of a group still on the table. */
export const left = (s: { balls: (Pt | null)[] }, g: Group) => s.balls.filter((p, b) => p && inGroup(g, b)).length;

export function createPool(seed: number): PoolState {
  let sd = seed;
  const r = () => {
    const [v, n] = nextRandom(sd);
    sd = n;
    return v;
  };
  // The rack: 1 at the apex, the 8 in the middle, a solid and a stripe in the back corners.
  const rest = [2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const cornerSolid = rest.findIndex(isSolid);
  const solid = rest.splice(cornerSolid, 1)[0];
  const cornerStripe = rest.findIndex(isStripe);
  const stripe = rest.splice(cornerStripe, 1)[0];
  const slots: Pt[] = [];
  const dy = R * Math.sqrt(3) * 1.002;
  for (let row = 0; row < 5; row++) for (let i = 0; i <= row; i++) slots.push([FOOT_SPOT[0] + (i - row / 2) * 2 * R * 1.002, FOOT_SPOT[1] + row * dy]);
  const order: number[] = [];
  let k = 0;
  for (let slot = 0; slot < 15; slot++) {
    if (slot === 0) order.push(1);
    else if (slot === 4) order.push(8);
    else if (slot === 10) order.push(r() < 0.5 ? solid : stripe);
    else if (slot === 14) order.push(order[10] === solid ? stripe : solid);
    else order.push(rest[k++]);
  }
  const balls: (Pt | null)[] = Array.from({ length: 16 }, () => null);
  balls[0] = [W / 2, HEAD * 0.55];
  order.forEach((b, slot) => (balls[b] = slots[slot]));
  return { players: 2, balls, turn: 0, solids: null, inHand: true, breakShot: true, count: 0, seed };
}

/** Somewhere the cue ball may go: on the table, clear of other balls, behind the head string for the break. */
export function canPlace(s: PoolState, x: number, y: number) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x < R || x > W - R || y < R || y > L - R) return false;
  if (s.breakShot && y > HEAD) return false;
  for (let b = 1; b < 16; b++) {
    const p = s.balls[b];
    if (!p) continue;
    const dx = p[0] - x;
    const dy = p[1] - y;
    if (dx * dx + dy * dy < 4 * R * R * 1.01) return false;
  }
  for (const pk of POCKETS) {
    const dx = pk.at[0] - x;
    const dy = pk.at[1] - y;
    if (dx * dx + dy * dy < pk.r * pk.r * 1.6) return false;
  }
  return true;
}

export function clampCue(vx: number, vy: number): Pt {
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return [0, 0.5];
  const sp = Math.sqrt(vx * vx + vy * vy);
  if (sp > MAX_SPEED) return [(vx / sp) * MAX_SPEED, (vy / sp) * MAX_SPEED];
  if (sp < 0.05) return [0, 0.05];
  return [vx, vy];
}

/** Strike the cue ball with this velocity and watch everything roll until it stops. */
export function simulate(balls: (Pt | null)[], vx0: number, vy0: number): PoolShot {
  const [vx, vy] = clampCue(vx0, vy0);
  const n = balls.length;
  const x = balls.map((p) => (p ? p[0] : 0));
  const y = balls.map((p) => (p ? p[1] : 0));
  const on = balls.map((p) => !!p);
  const ux = balls.map(() => 0);
  const uy = balls.map(() => 0);
  const moving = balls.map(() => false);
  ux[0] = vx;
  uy[0] = vy;
  moving[0] = true;
  const pottedAt = balls.map(() => -1);
  const potted: number[] = [];
  const events: PoolEvent[] = [];
  const track: number[] = [];
  let frames = 0;
  let first = -1;
  const perFrame = Math.round(1 / DT / FPS);
  const record = () => {
    for (let b = 0; b < n; b++) track.push(x[b], y[b]);
    frames++;
  };
  record();
  let lastRail = -1;
  for (let i = 1; i * DT < 14; i++) {
    const t = i * DT;
    let any = false;
    for (let b = 0; b < n; b++) {
      if (!on[b] || !moving[b]) continue;
      const sp = Math.sqrt(ux[b] * ux[b] + uy[b] * uy[b]);
      const slow = sp - ROLL * DT - DRAG * sp * DT;
      if (slow <= 0.004) {
        ux[b] = 0;
        uy[b] = 0;
        moving[b] = false;
        continue;
      }
      ux[b] *= slow / sp;
      uy[b] *= slow / sp;
      x[b] += ux[b] * DT;
      y[b] += uy[b] * DT;
      any = true;
      // Into a pocket?
      let dropped = false;
      for (const pk of POCKETS) {
        const dx = x[b] - pk.at[0];
        const dy = y[b] - pk.at[1];
        if (dx * dx + dy * dy < pk.r * pk.r) {
          on[b] = false;
          moving[b] = false;
          pottedAt[b] = frames;
          potted.push(b);
          events.push({ t, kind: 'pocket', ball: b, power: sp });
          x[b] = pk.at[0];
          y[b] = pk.at[1];
          dropped = true;
          break;
        }
      }
      if (dropped) continue;
      // Off the cushions.
      let rail = false;
      if (x[b] < R) {
        x[b] = 2 * R - x[b];
        ux[b] = -ux[b] * CUSHION_E;
        uy[b] *= 0.96;
        rail = true;
      } else if (x[b] > W - R) {
        x[b] = 2 * (W - R) - x[b];
        ux[b] = -ux[b] * CUSHION_E;
        uy[b] *= 0.96;
        rail = true;
      }
      if (y[b] < R) {
        y[b] = 2 * R - y[b];
        uy[b] = -uy[b] * CUSHION_E;
        ux[b] *= 0.96;
        rail = true;
      } else if (y[b] > L - R) {
        y[b] = 2 * (L - R) - y[b];
        uy[b] = -uy[b] * CUSHION_E;
        ux[b] *= 0.96;
        rail = true;
      }
      if (rail && t - lastRail > 0.04 && sp > 0.15) {
        events.push({ t, kind: 'rail', power: sp });
        lastRail = t;
      }
    }
    // Balls into balls.
    for (let a = 0; a < n; a++) {
      if (!on[a]) continue;
      for (let b = a + 1; b < n; b++) {
        if (!on[b] || (!moving[a] && !moving[b])) continue;
        const dx = x[b] - x[a];
        const dy = y[b] - y[a];
        const d2 = dx * dx + dy * dy;
        if (d2 >= 4 * R * R || d2 === 0) continue;
        const d = Math.sqrt(d2);
        const nx = dx / d;
        const ny = dy / d;
        const over = (2 * R - d) / 2;
        x[a] -= nx * over;
        y[a] -= ny * over;
        x[b] += nx * over;
        y[b] += ny * over;
        const vrel = (ux[b] - ux[a]) * nx + (uy[b] - uy[a]) * ny;
        if (vrel >= 0) continue;
        const dv = ((1 + BALL_E) / 2) * vrel;
        ux[a] += dv * nx;
        uy[a] += dv * ny;
        ux[b] -= dv * nx;
        uy[b] -= dv * ny;
        moving[a] = true;
        moving[b] = true;
        if (first < 0 && (a === 0 || b === 0)) first = a === 0 ? b : a;
        events.push({ t, kind: 'clack', power: -vrel });
      }
    }
    if (i % perFrame === 0) record();
    if (!any) break;
  }
  record();
  const end = balls.map((p, b) => (p && on[b] ? ([x[b], y[b]] as Pt) : null));
  return { track, frames, pottedAt, potted, first, events, end, ms: Math.round((frames / FPS) * 1000) };
}

/** Where the 8 goes back after it's potted on the break: its spot, or the nearest clear place up the table. */
function respot(balls: (Pt | null)[]): Pt {
  for (let k = 0; k < 40; k++) {
    const y = FOOT_SPOT[1] + k * R * 0.5;
    const clear = balls.every((p) => !p || (p[0] - FOOT_SPOT[0]) * (p[0] - FOOT_SPOT[0]) + (p[1] - y) * (p[1] - y) >= 4 * R * R);
    if (clear && y < L - R) return [FOOT_SPOT[0], y];
  }
  return [FOOT_SPOT[0], FOOT_SPOT[1] - 4 * R];
}

/** Your shot; the same state back when it isn't yours, or the cue ball can't go where you put it. */
export function shootPool(s: PoolState, seat: number, a: PoolAction): PoolState {
  if (s.winner !== undefined || seat !== s.turn || a.type !== 'cue') return s;
  const balls = s.balls.slice();
  if (s.inHand && a.x !== undefined && a.y !== undefined) {
    if (!canPlace(s, a.x, a.y)) return s;
    balls[0] = [a.x, a.y];
  }
  if (!balls[0]) return s;
  const cue = balls[0];
  const [vx, vy] = clampCue(a.vx, a.vy);
  const shot = simulate(balls, vx, vy);
  const mine = groupOf(s, seat);
  const clearedBefore = mine !== null && left(s, mine) === 0;
  const scratch = shot.potted.includes(0);
  const eight = shot.potted.includes(8);
  // What the cue ball had to hit first.
  let foul: string | null = null;
  if (shot.first < 0) foul = 'No ball hit';
  else if (!s.breakShot) {
    if (clearedBefore ? shot.first !== 8 : mine ? !inGroup(mine, shot.first) : shot.first === 8) foul = 'Wrong ball first';
  }
  if (scratch) foul = 'Scratch';
  const objects = shot.potted.filter((b) => b !== 0 && b !== 8);
  const end = shot.end.slice();
  const other = (seat + 1) % s.players;
  let note: string | null = null;
  let winner: number | undefined;
  let solids = s.solids;
  if (eight) {
    if (s.breakShot) {
      end[8] = respot(end);
      note = '8 back on its spot';
    } else if (foul || !clearedBefore) {
      winner = other;
      note = foul ? '8 with a foul' : '8 too early';
    } else {
      winner = seat;
      note = '8-ball!';
    }
  }
  // Open table: the first ball potted after the break picks your group.
  if (winner === undefined && solids === null && !s.breakShot && !foul && objects.length) {
    solids = isSolid(objects[0]) ? seat : other;
    note = solids === seat ? 'Solids' : 'Stripes';
  }
  const myGroup = solids === null ? null : solids === seat ? 'solids' : 'stripes';
  const scored = s.breakShot || mine === null ? objects.length > 0 : objects.some((b) => inGroup(myGroup as Group, b));
  const again = winner === undefined && !foul && scored;
  return {
    ...s,
    balls: end,
    solids,
    turn: winner !== undefined ? s.turn : again ? seat : other,
    inHand: winner === undefined && (!!foul || !end[0]),
    breakShot: false,
    winner,
    count: s.count + 1,
    last: { seat, balls, cue, vx, vy, potted: shot.potted, foul, note, ms: shot.ms },
  };
}

/** Turns the table so `seat` is seat 0 (the table itself doesn't move). */
export function rotatePool(s: PoolState, seat: number): PoolState {
  if (seat === 0) return { ...s, seed: 0 };
  const rot = (i: number) => (i - seat + s.players) % s.players;
  return {
    ...s,
    seed: 0,
    turn: rot(s.turn),
    solids: s.solids === null ? null : rot(s.solids),
    winner: s.winner === undefined || s.winner < 0 ? s.winner : rot(s.winner),
    last: s.last && { ...s.last, seat: rot(s.last.seat) },
  };
}

/** How long the last shot takes to watch. */
export const poolReplayMs = (s: PoolState) => (s.last?.ms ?? 0) + 900;

/** The balls a seat should aim at now. */
export function targets(s: PoolState, seat: number): number[] {
  const g = groupOf(s, seat);
  if (g && left(s, g) === 0) return [8];
  const out: number[] = [];
  for (let b = 1; b < 16; b++) if (s.balls[b] && b !== 8 && (!g || inGroup(g, b))) out.push(b);
  return out.length ? out : [8];
}

/** How close the nearest ball comes to the line from a to b (ignoring some balls). */
function lineClear(balls: (Pt | null)[], a: Pt, b: Pt, skip: number[]) {
  const ex = b[0] - a[0];
  const ey = b[1] - a[1];
  const len2 = ex * ex + ey * ey;
  if (len2 === 0) return true;
  for (let k = 0; k < balls.length; k++) {
    const p = balls[k];
    if (!p || skip.includes(k)) continue;
    let u = ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / len2;
    if (u <= 0 || u >= 1) continue;
    u = u < 0 ? 0 : u > 1 ? 1 : u;
    const dx = p[0] - (a[0] + ex * u);
    const dy = p[1] - (a[1] + ey * u);
    if (dx * dx + dy * dy < 4 * R * R * 0.98) return false;
  }
  return true;
}

/** The computer's shot: it lines up ghost balls into every pocket, tries the clear ones, picks the best and cues it a little off. */
export function poolBot(s: PoolState, seat: number, skill = 0.5): PoolAction {
  let seed = s.seed + s.count * 7919 + seat * 17;
  const r = () => {
    const [v, n] = nextRandom(seed);
    seed = n;
    return v;
  };
  const off = (a: PoolAction): PoolAction => {
    const e = (r() + r() - 1) * (0.009 + 0.04 * (1 - skill));
    const m = 1 + (r() + r() - 1) * (0.05 + 0.12 * (1 - skill));
    return { ...a, vx: (a.vx - e * a.vy) * m, vy: (a.vy + e * a.vx) * m };
  };
  if (s.breakShot) {
    const x = W / 2 + (r() - 0.5) * 0.3;
    const cy = HEAD * 0.6;
    const dx = FOOT_SPOT[0] - x;
    const dy = FOOT_SPOT[1] - cy;
    const d = Math.sqrt(dx * dx + dy * dy);
    const sp = 5.5 + r() * 1.2;
    return off({ type: 'cue', x, y: cy, vx: (dx / d) * sp, vy: (dy / d) * sp });
  }
  const aims = targets(s, seat);
  let best: PoolAction | null = null;
  let bestScore = -Infinity;
  const score = (next: PoolState) => {
    if (next === s) return -Infinity;
    if (next.winner !== undefined) return next.winner === seat ? 1000 : -1000;
    let v = 0;
    if (next.last?.foul) v -= 60;
    if (next.turn === seat) v += 40;
    const g = groupOf(next, seat);
    if (g) v += (7 - left(next, g)) * 6 - (7 - left(next, g === 'solids' ? 'stripes' : 'solids')) * 3;
    return v + r() * 2;
  };
  for (const t of aims) {
    const tp = s.balls[t]!;
    for (const pk of POCKETS) {
      const px = pk.at[0] - tp[0];
      const py = pk.at[1] - tp[1];
      const pd = Math.sqrt(px * px + py * py);
      if (pd < 1e-6) continue;
      const ux = px / pd;
      const uy = py / pd;
      const ghost: Pt = [tp[0] - ux * 2 * R, tp[1] - uy * 2 * R];
      let cue = s.balls[0];
      let place: Pt | null = null;
      if (s.inHand) {
        // Put the cue ball straight behind the ghost ball.
        for (const back of [0.25, 0.15, 0.4]) {
          const c: Pt = [ghost[0] - ux * back, ghost[1] - uy * back];
          if (canPlace(s, c[0], c[1])) {
            place = c;
            break;
          }
        }
        if (!place) continue;
        cue = place;
      }
      if (!cue) continue;
      const cx = ghost[0] - cue[0];
      const cy = ghost[1] - cue[1];
      const cd = Math.sqrt(cx * cx + cy * cy);
      if (cd < 1e-6) continue;
      const dx = cx / cd;
      const dy = cy / cd;
      // Too thin a cut to make.
      if (dx * ux + dy * uy < 0.3) continue;
      if (!lineClear(s.balls, cue, ghost, [0, t]) || !lineClear(s.balls, tp, pk.at, [0, t])) continue;
      for (const sp of [1.1 + (cd + pd) * 0.8, 1.8 + (cd + pd) * 1.1, 3.2 + (cd + pd)]) {
        const a: PoolAction = { type: 'cue', vx: dx * sp, vy: dy * sp, ...(place ? { x: place[0], y: place[1] } : {}) };
        const v = score(shootPool(s, seat, a));
        if (v > bestScore) {
          bestScore = v;
          best = a;
        }
      }
    }
  }
  if (!best) {
    // Nothing clear: roll into the nearest ball we're allowed to hit.
    let cue = s.balls[0];
    let place: Pt | null = null;
    if (s.inHand || !cue) {
      for (let k = 0; k < 30 && !place; k++) {
        const c: Pt = [R + r() * (W - 2 * R), R + r() * ((s.breakShot ? HEAD : L) - 2 * R)];
        if (canPlace(s, c[0], c[1])) place = c;
      }
      cue = place ?? [W / 2, HEAD * 0.5];
    }
    let near = aims[0];
    let nd = Infinity;
    for (const t of aims) {
      const p = s.balls[t]!;
      const d = (p[0] - cue![0]) ** 2 + (p[1] - cue![1]) ** 2;
      if (d < nd) {
        nd = d;
        near = t;
      }
    }
    const p = s.balls[near]!;
    const dx = p[0] - cue![0];
    const dy = p[1] - cue![1];
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    best = { type: 'cue', vx: (dx / d) * 2, vy: (dy / d) * 2, ...(place ? { x: place[0], y: place[1] } : {}) };
  }
  return off(best);
}
