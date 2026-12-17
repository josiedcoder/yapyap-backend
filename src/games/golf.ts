// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/golf.ts) by scripts/sync-game-rules.mjs: don't edit here.
/**
 * Mini Golf: nine holes, fewest strokes wins. Each player putts until they hole out (or reach
 * the six-stroke limit), then the next player goes; after everyone is done, on to the next hole.
 *
 * Holes are drawn from above in course units (about a third of a metre): x to the right, y up
 * the screen towards the cup. A putt is the ball's starting velocity. The roll is worked out
 * step by step with plain arithmetic only (no trig), so the phone, the server and everyone
 * watching see the same bank shots.
 */
import { nextRandom } from "./rng.js";

export const BALL_R = 0.08;
export const CUP_R = 0.13;
export const MAX_SPEED = 4.6;
export const MAX_STROKES = 6;
const FRICTION = 0.78;
const SAND = 3.6;
const WALL_E = 0.72;
const BUMPER_E = 0.9;
/** Faster than this and the ball skips over the cup. */
const CUP_SPEED = 1.35;
const DT = 1 / 240;
/** Frames per second of the recorded roll. */
export const FPS = 60;

type Pt = [number, number];
export type Area = { rect: [number, number, number, number] } | { circle: [number, number, number] } | { ring: [number, number, number, number] };
export type Hole = {
  name: string;
  par: number;
  tee: Pt;
  cup: Pt;
  /** The outer wall, corner by corner. */
  wall: Pt[];
  /** Solid blocks inside the course. */
  blocks?: Pt[][];
  bumpers?: [number, number, number][];
  sand?: Area[];
  water?: Area[];
  /** Dry ground over water: bridges and the island. */
  dry?: Area[];
  /** Ground that slopes: a steady pull, or a bowl pulling to its middle. */
  slopes?: ({ rect: [number, number, number, number]; ax: number; ay: number } | { bowl: [number, number, number]; k: number })[];
};

const rect = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

export const HOLES: Hole[] = [
  { name: 'First Putt', par: 2, tee: [0.7, 0.5], cup: [0.7, 4.9], wall: rect(0, 0, 1.4, 5.5), bumpers: [[0.52, 2.9, 0.11]] },
  {
    name: 'Dogleg',
    par: 3,
    tee: [0.6, 0.5],
    cup: [2.55, 4.7],
    wall: [
      [0, 0],
      [1.2, 0],
      [1.2, 4.0],
      [3.0, 4.0],
      [3.0, 5.4],
      [0, 5.4],
    ],
    bumpers: [[0.25, 5.15, 0.1]],
  },
  {
    name: 'Bumper Alley',
    par: 2,
    tee: [0.8, 0.5],
    cup: [0.8, 5.4],
    wall: rect(0, 0, 1.6, 6),
    bumpers: [
      [0.42, 2.0, 0.13],
      [1.18, 2.0, 0.13],
      [0.8, 3.3, 0.15],
      [0.38, 4.5, 0.12],
      [1.22, 4.5, 0.12],
    ],
  },
  {
    name: 'The Ramp',
    par: 3,
    tee: [0.8, 0.5],
    cup: [1.15, 5.3],
    wall: rect(0, 0, 1.6, 6),
    slopes: [
      { rect: [0, 2.2, 1.6, 3.6], ax: 0, ay: -1.1 },
      { rect: [0, 4.4, 1.6, 6], ax: 0.32, ay: 0 },
    ],
  },
  {
    name: 'Sand Trap',
    par: 2,
    tee: [0.9, 0.5],
    cup: [0.9, 5.05],
    wall: rect(0, 0, 1.8, 6),
    sand: [{ circle: [0.9, 4.2, 0.45] }, { rect: [0, 2.4, 0.62, 3.3] }, { rect: [1.3, 1.4, 1.8, 2.1] }],
    bumpers: [
      [0.42, 5.12, 0.1],
      [1.38, 5.12, 0.1],
    ],
  },
  {
    name: 'Water Bridge',
    par: 3,
    tee: [0.5, 0.5],
    cup: [1.5, 5.3],
    wall: rect(0, 0, 2, 6),
    water: [{ rect: [0, 2.6, 2, 3.6] }],
    dry: [{ rect: [0.78, 2.6, 1.22, 3.6] }],
    bumpers: [[1.0, 4.4, 0.12]],
  },
  {
    name: 'Zig Zag',
    par: 3,
    tee: [0.5, 0.6],
    cup: [1.9, 5.7],
    wall: rect(0, 0, 2.4, 6.4),
    blocks: [rect(0, 2.0, 1.6, 2.4), rect(0.8, 4.0, 2.4, 4.4)],
  },
  {
    name: 'Island Green',
    par: 3,
    tee: [1.2, 0.6],
    cup: [1.2, 4.9],
    wall: rect(0, 0, 2.8, 6.4),
    water: [{ ring: [1.2, 4.9, 0.55, 1.05] }],
    dry: [{ rect: [1.06, 3.7, 1.34, 4.4] }, { rect: [1.7, 4.76, 2.8, 5.04] }],
  },
  {
    name: 'The Funnel',
    par: 2,
    tee: [1.1, 0.5],
    cup: [1.1, 4.7],
    wall: rect(0, 0, 2.2, 6),
    slopes: [{ bowl: [1.1, 4.7, 0.72], k: 1.05 }],
    bumpers: [
      [0.5, 3.1, 0.12],
      [1.7, 3.1, 0.12],
      [1.1, 2.3, 0.14],
    ],
  },
];
export const HOLE_COUNT = HOLES.length;

const inArea = (a: Area, x: number, y: number) => {
  if ('rect' in a) return x >= a.rect[0] && x <= a.rect[2] && y >= a.rect[1] && y <= a.rect[3];
  if ('circle' in a) {
    const dx = x - a.circle[0];
    const dy = y - a.circle[1];
    return dx * dx + dy * dy <= a.circle[2] * a.circle[2];
  }
  const dx = x - a.ring[0];
  const dy = y - a.ring[1];
  const d2 = dx * dx + dy * dy;
  return d2 >= a.ring[2] * a.ring[2] && d2 <= a.ring[3] * a.ring[3];
};
const inAny = (list: Area[] | undefined, x: number, y: number) => !!list && list.some((a) => inArea(a, x, y));

/** Every wall as a segment: the outer wall and the sides of each block. */
export function segments(h: Hole): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  for (const poly of [h.wall, ...(h.blocks ?? [])]) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      out.push([a[0], a[1], b[0], b[1]]);
    }
  }
  return out;
}

export type GolfAction = { type: 'putt'; vx: number; vy: number };
export type PuttEvent = { t: number; kind: 'wall' | 'bumper' | 'sand' | 'water' | 'cup' | 'lip' };
export type Putt = {
  /** x, y pairs at 60 frames a second. */
  path: number[];
  events: PuttEvent[];
  end: Pt;
  holed: boolean;
  water: boolean;
  ms: number;
};

/** Keeps a putt within what a putter can hit. */
export function clampPutt(vx: number, vy: number): Pt {
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return [0, 0.5];
  const sp = Math.sqrt(vx * vx + vy * vy);
  if (sp > MAX_SPEED) return [(vx / sp) * MAX_SPEED, (vy / sp) * MAX_SPEED];
  if (sp < 0.05) return [0, 0.05];
  return [vx, vy];
}

/** The putt from `from` with this velocity, on this hole. */
export function putt(hole: number, from: Pt, vx0: number, vy0: number): Putt {
  const h = HOLES[hole];
  const segs = segments(h);
  const [vx, vy] = clampPutt(vx0, vy0);
  const b = { x: from[0], y: from[1], vx, vy };
  const path: number[] = [b.x, b.y];
  const events: PuttEvent[] = [];
  const perFrame = Math.round(1 / DT / FPS);
  let holed = false;
  let water = false;
  let wasSand = inAny(h.sand, b.x, b.y);
  let lastLip = -1;
  for (let i = 1; i * DT < 14; i++) {
    const t = i * DT;
    // Slopes pull; the ground slows it.
    let ax = 0;
    let ay = 0;
    for (const s of h.slopes ?? []) {
      if ('rect' in s) {
        if (b.x >= s.rect[0] && b.x <= s.rect[2] && b.y >= s.rect[1] && b.y <= s.rect[3]) {
          ax += s.ax;
          ay += s.ay;
        }
      } else {
        const dx = s.bowl[0] - b.x;
        const dy = s.bowl[1] - b.y;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d < s.bowl[2] && d > 0.02) {
          ax += (dx / d) * s.k;
          ay += (dy / d) * s.k;
          // Rolling round a bowl loses speed fast, so it spirals in rather than orbiting.
          b.vx *= 1 - 1.4 * DT;
          b.vy *= 1 - 1.4 * DT;
        }
      }
    }
    const sand = inAny(h.sand, b.x, b.y);
    if (sand && !wasSand) events.push({ t, kind: 'sand' });
    wasSand = sand;
    b.vx += ax * DT;
    b.vy += ay * DT;
    const sp = Math.sqrt(b.vx * b.vx + b.vy * b.vy);
    const fr = sand ? SAND : FRICTION;
    const slow = sp - fr * DT;
    // Stopped, unless the slope is steep enough to start it rolling again.
    if (slow <= 0.02 && ax * ax + ay * ay <= fr * fr) {
      b.vx = 0;
      b.vy = 0;
      if (i % perFrame !== 0) path.push(b.x, b.y);
      break;
    }
    if (slow > 0) {
      b.vx *= slow / sp;
      b.vy *= slow / sp;
    } else {
      b.vx = 0;
      b.vy = 0;
    }
    b.x += b.vx * DT;
    b.y += b.vy * DT;
    // The cup: in if it's slow enough; a quick ball lips out and keeps going.
    const cx = h.cup[0] - b.x;
    const cy = h.cup[1] - b.y;
    const cd2 = cx * cx + cy * cy;
    if (cd2 < CUP_R * CUP_R) {
      const speed = Math.sqrt(b.vx * b.vx + b.vy * b.vy);
      if (speed < CUP_SPEED) {
        holed = true;
        events.push({ t, kind: 'cup' });
        // Drop it in the middle over a few frames.
        for (let k = 1; k <= 6; k++) path.push(b.x + (cx * k) / 6, b.y + (cy * k) / 6);
        break;
      }
      if (t - lastLip > 0.3) {
        events.push({ t, kind: 'lip' });
        lastLip = t;
        b.vx *= 0.8;
        b.vy *= 0.8;
      }
    } else if (cd2 < (CUP_R + BALL_R) * (CUP_R + BALL_R)) {
      // The lip pulls a slow ball in.
      const speed2 = b.vx * b.vx + b.vy * b.vy;
      if (speed2 < 0.36) {
        b.vx += cx * 6 * DT;
        b.vy += cy * 6 * DT;
      }
    }
    // Water: back to where you hit from, a stroke added.
    if (inAny(h.water, b.x, b.y) && !inAny(h.dry, b.x, b.y)) {
      water = true;
      events.push({ t, kind: 'water' });
      path.push(b.x, b.y);
      break;
    }
    // Walls.
    for (const [x1, y1, x2, y2] of segs) {
      const ex = x2 - x1;
      const ey = y2 - y1;
      const len2 = ex * ex + ey * ey;
      let u = ((b.x - x1) * ex + (b.y - y1) * ey) / len2;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const qx = x1 + ex * u;
      const qy = y1 + ey * u;
      const dx = b.x - qx;
      const dy = b.y - qy;
      const d2 = dx * dx + dy * dy;
      if (d2 >= BALL_R * BALL_R || d2 === 0) continue;
      const d = Math.sqrt(d2);
      const nx = dx / d;
      const ny = dy / d;
      b.x = qx + nx * BALL_R;
      b.y = qy + ny * BALL_R;
      const vn = b.vx * nx + b.vy * ny;
      if (vn < 0) {
        b.vx -= (1 + WALL_E) * vn * nx;
        b.vy -= (1 + WALL_E) * vn * ny;
        if (vn < -0.15) events.push({ t, kind: 'wall' });
      }
    }
    for (const [px, py, pr] of h.bumpers ?? []) {
      const dx = b.x - px;
      const dy = b.y - py;
      const reach = pr + BALL_R;
      const d2 = dx * dx + dy * dy;
      if (d2 >= reach * reach || d2 === 0) continue;
      const d = Math.sqrt(d2);
      const nx = dx / d;
      const ny = dy / d;
      b.x = px + nx * reach;
      b.y = py + ny * reach;
      const vn = b.vx * nx + b.vy * ny;
      if (vn < 0) {
        b.vx -= (1 + BUMPER_E) * vn * nx;
        b.vy -= (1 + BUMPER_E) * vn * ny;
        if (vn < -0.1) events.push({ t, kind: 'bumper' });
      }
    }
    if (i % perFrame === 0) path.push(b.x, b.y);
  }
  const n = path.length;
  const end: Pt = water ? from : holed ? h.cup : [path[n - 2], path[n - 1]];
  return { path, events, end, holed, water, ms: Math.round((n / 2 / FPS) * 1000) };
}

export type GolfState = {
  players: number;
  hole: number;
  /** Strokes each seat took on each hole so far. */
  strokes: number[][];
  /** Where each seat's ball lies on this hole; null on the tee. */
  pos: (Pt | null)[];
  /** Who has finished this hole. */
  done: boolean[];
  turn: number;
  /** -1 for a tie. */
  winner?: number;
  count: number;
  last?: { seat: number; hole: number; from: Pt; vx: number; vy: number; holed: boolean; water: boolean; picked: boolean; strokes: number; ms: number };
  seed: number;
};

export function createGolf(players: number, seed: number): GolfState {
  return {
    players,
    hole: 0,
    strokes: Array.from({ length: players }, () => [0]),
    pos: Array.from({ length: players }, () => null),
    done: Array.from({ length: players }, () => false),
    turn: 0,
    count: 0,
    seed,
  };
}

export const totalStrokes = (s: number[]) => s.reduce((a, b) => a + b, 0);
/** Strokes against par over the holes played (a hole still in play counts at par). */
export function toPar(s: GolfState, seat: number) {
  let n = 0;
  s.strokes[seat].forEach((k, h) => {
    if (h < s.hole || s.done[seat] || s.winner !== undefined) n += k - HOLES[h].par;
  });
  return n;
}
export const parLabel = (n: number) => (n === 0 ? 'E' : n > 0 ? `+${n}` : String(n));
/** How a hole went, in golf words. */
export function scoreName(strokes: number, par: number) {
  if (strokes === 1) return 'Hole in one!';
  const d = strokes - par;
  return d <= -2 ? 'Eagle!' : d === -1 ? 'Birdie!' : d === 0 ? 'Par' : d === 1 ? 'Bogey' : d === 2 ? 'Double bogey' : `+${d}`;
}

export const ballAt = (s: GolfState, seat: number): Pt => s.pos[seat] ?? HOLES[s.hole].tee;

/** Your putt; the same state back when it isn't yours to take. */
export function stroke(s: GolfState, seat: number, a: GolfAction): GolfState {
  if (s.winner !== undefined || seat !== s.turn || a.type !== 'putt' || s.done[seat]) return s;
  const [vx, vy] = clampPutt(a.vx, a.vy);
  const from = ballAt(s, seat);
  const p = putt(s.hole, from, vx, vy);
  let k = s.strokes[seat][s.hole] + 1 + (p.water ? 1 : 0);
  let finished = p.holed;
  let picked = false;
  if (!finished && k >= MAX_STROKES) {
    k = MAX_STROKES;
    finished = true;
    picked = true;
  }
  if (p.holed) k = Math.min(k, MAX_STROKES);
  const strokes = s.strokes.map((l, i) => (i === seat ? l.map((n, h) => (h === s.hole ? k : n)) : l));
  const pos = s.pos.map((q, i) => (i === seat ? (finished ? null : p.end) : q));
  const done = s.done.map((d, i) => (i === seat ? finished : d));
  let next: GolfState = {
    ...s,
    strokes,
    pos,
    done,
    count: s.count + 1,
    last: { seat, hole: s.hole, from, vx, vy, holed: p.holed, water: p.water, picked, strokes: k, ms: p.ms },
  };
  if (finished) {
    // Next player still to finish this hole, else the next hole, else the end.
    let t = -1;
    for (let j = 1; j <= s.players; j++) {
      const c = (seat + j) % s.players;
      if (!done[c]) {
        t = c;
        break;
      }
    }
    if (t >= 0) next = { ...next, turn: t };
    else if (s.hole + 1 < HOLE_COUNT) {
      next = {
        ...next,
        hole: s.hole + 1,
        strokes: strokes.map((l) => [...l, 0]),
        pos: pos.map(() => null),
        done: done.map(() => false),
        turn: 0,
      };
    } else {
      const totals = strokes.map(totalStrokes);
      const best = Math.min(...totals);
      const leaders = totals.flatMap((n, i) => (n === best ? [i] : []));
      next = { ...next, winner: leaders.length === 1 ? leaders[0] : -1 };
    }
  }
  return next;
}

/** The computer's putt: it pictures a spread of putts, picks the best, then hits it a little off. */
export function golfBot(s: GolfState, seat: number, skill = 0.5): GolfAction {
  let seed = s.seed + s.count * 7919 + seat * 131;
  const r = () => {
    const [v, n] = nextRandom(seed);
    seed = n;
    return v;
  };
  const h = HOLES[s.hole];
  const from = ballAt(s, seat);
  const xs = h.wall.map((p) => p[0]);
  const ys = h.wall.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const tries = 12 + Math.round(skill * 44);
  let best: GolfAction = { type: 'putt', vx: 0, vy: 1 };
  let bestCost = Infinity;
  for (let k = 0; k < tries; k++) {
    // Half straight at the cup, half anywhere on the course (bank shots, round corners).
    const tx = k % 2 === 0 ? h.cup[0] + (r() - 0.5) * 0.3 : x0 + r() * (x1 - x0);
    const ty = k % 2 === 0 ? h.cup[1] + (r() - 0.5) * 0.3 : y0 + r() * (y1 - y0);
    const dx = tx - from[0];
    const dy = ty - from[1];
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const speed = MAX_SPEED * (0.2 + r() * 0.8);
    const p = putt(s.hole, from, (dx / d) * speed, (dy / d) * speed);
    const ex = p.end[0] - h.cup[0];
    const ey = p.end[1] - h.cup[1];
    const cost = p.holed ? -10 : Math.sqrt(ex * ex + ey * ey) + (p.water ? 4 : 0);
    if (cost < bestCost) {
      bestCost = cost;
      best = { type: 'putt', vx: (dx / d) * speed, vy: (dy / d) * speed };
    }
  }
  // Off by a little: a small turn and a bit too hard or soft.
  const e = (r() + r() - 1) * (0.028 + 0.13 * (1 - skill));
  const m = 1 + (r() + r() - 1) * (0.05 + 0.24 * (1 - skill));
  return { type: 'putt', vx: (best.vx - e * best.vy) * m, vy: (best.vy + e * best.vx) * m };
}

/** Turns the table so `seat` is seat 0. */
export function rotateGolf(s: GolfState, seat: number): GolfState {
  const n = s.players;
  const rot = (i: number) => (i - seat + n) % n;
  const from = <T,>(list: T[]) => list.map((_, i) => list[(i + seat) % n]);
  return {
    ...s,
    seed: 0,
    strokes: from(s.strokes),
    pos: from(s.pos),
    done: from(s.done),
    turn: rot(s.turn),
    winner: s.winner === undefined || s.winner < 0 ? s.winner : rot(s.winner),
    last: s.last && { ...s.last, seat: rot(s.last.seat) },
  };
}

/** How long the last putt takes to watch. */
export const golfReplayMs = (s: GolfState) => (s.last?.ms ?? 0) + 1200;
