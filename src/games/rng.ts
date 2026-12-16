// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/rng.ts): the server runs the same rules for online matches. Keep them in step.
/**
 * Seeded random numbers (mulberry32). Game state carries the seed, so a game
 * can be replayed exactly, and later the server can own the seed so nobody
 * can fake a dice roll or a shuffle from their phone.
 */
export function nextRandom(seed: number): [value: number, seed: number] {
  let t = (seed + 0x6d2b79f5) | 0;
  const nextSeed = t;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return [((t ^ (t >>> 14)) >>> 0) / 4294967296, nextSeed];
}

/** A Math.random-style function that walks a seed; handy for one-off shuffles. */
export function randomFrom(seed: number) {
  let s = seed;
  return () => {
    const [v, n] = nextRandom(s);
    s = n;
    return v;
  };
}

export const newSeed = () => Math.floor(Math.random() * 2 ** 31);
