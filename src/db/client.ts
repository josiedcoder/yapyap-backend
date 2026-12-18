import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { config } from "../config.js";
import { countQuery } from "../lib/req-stats.js";
import { logger } from "../logger.js";
import * as schema from "./schema.js";

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  // Per API server: with several servers, keep the total under Postgres's max_connections.
  max: config.DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  // Without keepalives, a router on the way can drop an idle connection silently, and the
  // next query on it fails.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// An idle client losing its connection must not crash the process.
pool.on("error", (err) => logger.error({ err }, "postgres pool error"));

/** The connection never opened: the query didn't run, so trying again is always safe. */
const CONNECT_FAILED = /timeout exceeded when trying to connect|Connection terminated due to connection timeout|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/;
/** The connection dropped mid-way: safe to try again only for queries that change nothing. */
const CONNECTION_LOST = /Connection terminated unexpectedly|ECONNRESET|EPIPE|ETIMEDOUT/;
const READ_ONLY = (text: string) => /^\s*(select|with)\b/i.test(text) && !/\b(insert|update|delete)\b/i.test(text);
const RETRY_DELAYS_MS = [100, 400];
/**
 * Only quick failures are retried (a dead pooled connection, a refused connect). One that
 * took longer was a timeout: the request has already waited its turn, so it fails at once.
 */
const RETRY_WITHIN_MS = 2_000;

/**
 * True for errors that mean the database couldn't be reached (rather than a bad query),
 * so callers can say "try again" instead of "something went wrong".
 */
export function isConnectionError(err: unknown) {
  for (let current = err, depth = 0; current && depth < 5; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    if (CONNECT_FAILED.test(message) || CONNECTION_LOST.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Wraps pg's query so brief network drops between this server and the database are
 * retried where that's safe: a connection that never opened (nothing ran), or a read that
 * was cut off. Writes that may have gone through are never repeated. (Queries inside a
 * transaction use their own client and aren't retried.)
 */
export function retryingQuery(
  query: (...args: unknown[]) => Promise<unknown>,
  {
    wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  }: { wait?: (ms: number) => Promise<void>; now?: () => number } = {},
) {
  return async (...args: unknown[]) => {
    const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string } | undefined)?.text ?? "");
    const started = now();
    for (let attempt = 0; ; attempt++) {
      try {
        return await query(...args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const retryable =
          (CONNECT_FAILED.test(message) || (CONNECTION_LOST.test(message) && READ_ONLY(text))) &&
          now() - started < RETRY_WITHIN_MS;
        if (!retryable || attempt >= RETRY_DELAYS_MS.length) throw err;
        logger.warn({ attempt: attempt + 1, message }, "database connection problem; trying the query again");
        await wait(RETRY_DELAYS_MS[attempt]!);
      }
    }
  };
}

const retrying = retryingQuery(pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>);
pool.query = (async (...args: unknown[]) => {
  const started = performance.now();
  try {
    return await retrying(...args);
  } finally {
    countQuery(performance.now() - started);
  }
}) as typeof pool.query;

export const db = drizzle({ client: pool, schema });

export type Db = typeof db;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
