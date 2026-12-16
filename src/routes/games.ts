import { and, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { gameResults, users } from "../db/schema.js";
import { HttpError } from "../lib/errors.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";

/** Games that report a winner. The ids match the app's. */
export const RANKED_GAMES = ["ludo", "whot", "snakes", "draw", "truth-dare", "table-tennis", "race", "arena"] as const;

export function gameRoutes() {
  const router = Router();

  /** The phone reports a finished game: win, loss or draw. */
  router.post("/results", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z.object({ game: z.enum(RANKED_GAMES), result: z.enum(["win", "loss", "draw"]) }).parse(req.body);
    // A game takes minutes; more than this an hour isn't real play.
    const hour = key("game-results", me, String(Math.floor(Date.now() / 3_600_000)));
    const n = await redis.incr(hour);
    if (n === 1) await redis.expire(hour, 3_600);
    if (n > 40) throw new HttpError(429, "too_many_games", "That's a lot of games. Take a break and come back soon.");
    await db.insert(gameResults).values({ userId: me, game: body.game, result: body.result });
    res.status(201).json({ ok: true });
  });

  return router;
}

/**
 * Sample players keep the gaming rankings alive: a history when there is none yet, then a
 * game every couple of minutes. Real players rank alongside them.
 */
export async function demoGames() {
  const demo = await db.select({ id: users.id }).from(users).where(eq(users.demo, true));
  if (!demo.length) return;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(Math.random() * xs.length)]!;
  // Some players are better than others, so the board has a shape.
  const skill = new Map(demo.map((d, i) => [d.id, 0.25 + ((i * 37) % 60) / 100]));
  const one = (ago: number) => {
    const userId = pick(demo).id;
    const r = Math.random();
    const result = r < skill.get(userId)! ? "win" : r > 0.95 ? "draw" : "loss";
    return { userId, game: pick(RANKED_GAMES), result, createdAt: new Date(Date.now() - ago) } as const;
  };
  const [has] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(gameResults)
    .innerJoin(users, and(eq(users.id, gameResults.userId), eq(users.demo, true)));
  if (!has?.n) {
    const rows = Array.from({ length: 900 }, () => one(Math.random() * 30 * 86_400_000));
    await db.insert(gameResults).values(rows);
    logger.info({ rows: rows.length }, "sample game history added");
  }
  await db.insert(gameResults).values(one(0));
}
