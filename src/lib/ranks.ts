import { and, desc, gte, inArray, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { gameResults, giftSends } from "../db/schema.js";
import { RANKED_GAMES } from "../routes/games.js";
import { logger } from "../logger.js";
import { peopleByIds, type Person } from "./views.js";

export type BoardType = "hosts" | "gifters" | "games";
export type Period = "day" | "week" | "all";
export type RankedGame = (typeof RANKED_GAMES)[number];
export type BoardRow = { id: string; score: number; played?: number };

const windowOf = (period: Period) =>
  period === "day" ? sql`now() - interval '1 day'` : period === "week" ? sql`now() - interval '7 days'` : sql`'epoch'::timestamptz`;

/** The top 50 on one board, before hidden accounts are taken out. */
async function rawBoard(type: BoardType, period: Period, game?: RankedGame): Promise<BoardRow[]> {
  const window = windowOf(period);
  if (type === "games") {
    // Most wins; fewer games played breaks a tie. A game narrows it to that one.
    const wins = sql<number>`(count(*) filter (where ${gameResults.result} = 'win'))::int`;
    return db
      .select({ id: gameResults.userId, score: wins, played: sql<number>`count(*)::int` })
      .from(gameResults)
      // Games that were taken out of the app don't count any more.
      .where(and(eq(gameResults.ranked, true), gte(gameResults.createdAt, window), game ? eq(gameResults.game, game) : inArray(gameResults.game, [...RANKED_GAMES])))
      .groupBy(gameResults.userId)
      .having(sql`count(*) filter (where ${gameResults.result} = 'win') > 0`)
      .orderBy(desc(wins), sql`count(*)`)
      .limit(50);
  }
  const who = type === "hosts" ? giftSends.toId : giftSends.fromId;
  return db
    .select({ id: who, score: sql<number>`sum(${giftSends.coins})::int` })
    .from(giftSends)
    .where(gte(giftSends.createdAt, window))
    .groupBy(who)
    .orderBy(desc(sql`sum(${giftSends.coins})`))
    .limit(50);
}

/** A board as the Rankings page shows it: hidden accounts left out, ranks counted after that. */
export async function board(type: BoardType, period: Period, game?: RankedGame) {
  const rows = await rawBoard(type, period, game);
  const people = await peopleByIds(rows.map((r) => r.id));
  return rows.filter((r) => people.has(r.id)).map((r, i) => ({ rank: i + 1, person: people.get(r.id)! as Person, score: r.score, played: r.played }));
}

// ---------- Badges for profiles ----------

export type RankBadge = { board: BoardType; game: RankedGame | null; period: "week" | "all"; rank: number };

let cache: { at: number; boards: Map<string, string[]> } | null = null;
let building: Promise<Map<string, string[]>> | null = null;

/** Every board's top 10 (this week and all time), rebuilt at most every 10 minutes. */
async function topTens() {
  if (cache && Date.now() - cache.at < 10 * 60_000) return cache.boards;
  building ??= (async () => {
    const jobs: [string, BoardType, "week" | "all", RankedGame | undefined][] = [];
    for (const period of ["week", "all"] as const) {
      jobs.push([`hosts:${period}`, "hosts", period, undefined], [`gifters:${period}`, "gifters", period, undefined], [`games:${period}`, "games", period, undefined]);
      for (const g of RANKED_GAMES) jobs.push([`game:${g}:${period}`, "games", period, g]);
    }
    const boards = new Map<string, string[]>();
    // A few at a time, so the profile that warms the cache doesn't hog the database.
    for (let i = 0; i < jobs.length; i += 6) {
      await Promise.all(
        jobs.slice(i, i + 6).map(async ([k, type, period, game]) => {
          const rows = await board(type, period, game);
          boards.set(k, rows.slice(0, 10).map((r) => r.person.id));
        }),
      );
    }
    cache = { at: Date.now(), boards };
    return boards;
  })().finally(() => {
    building = null;
  });
  return building;
}

/** Where someone is in a top 10: their best place on each board, best first. */
export async function rankBadges(userId: string): Promise<RankBadge[]> {
  try {
    const boards = await topTens();
    const best = new Map<string, RankBadge>();
    for (const [k, ids] of boards) {
      const i = ids.indexOf(userId);
      if (i < 0) continue;
      const parts = k.split(":");
      const period = parts[parts.length - 1] as "week" | "all";
      const badge: RankBadge = parts[0] === "game" ? { board: "games", game: parts[1] as RankedGame, period, rank: i + 1 } : { board: parts[0] as BoardType, game: null, period, rank: i + 1 };
      const id = `${badge.board}:${badge.game ?? ""}`;
      const had = best.get(id);
      // The better place wins; on a tie, all time beats this week.
      if (!had || badge.rank < had.rank || (badge.rank === had.rank && period === "all")) best.set(id, badge);
    }
    const order = { hosts: 0, gifters: 1, games: 2 };
    return [...best.values()].sort((a, b) => a.rank - b.rank || order[a.board] - order[b.board] || (a.game ? 1 : 0) - (b.game ? 1 : 0));
  } catch (err) {
    logger.warn({ err }, "couldn't work out rank badges");
    return [];
  }
}
