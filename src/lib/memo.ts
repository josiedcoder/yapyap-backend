/**
 * A short in-memory cache for answers that are the same for everyone (rankings, the
 * country list). Requests that arrive while one is being worked out share it, and the
 * answer is kept for `ttlMs`. Per process, so several API servers may differ for that long.
 */
const store = new Map<string, { at: number; value: Promise<unknown> }>();

export function memo<T>(key: string, ttlMs: number, load: () => PromiseLike<T>): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>;
  // Settled once into a plain promise: a database query object would run again on each await.
  const value: Promise<T> = Promise.resolve().then(load);
  store.set(key, { at: now, value });
  // A failure isn't kept: the next request tries again.
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key);
  });
  // Keep the map small: forget anything long expired.
  if (store.size > 500) for (const [k, v] of store) if (now - v.at > 10 * 60_000) store.delete(k);
  return value;
}
