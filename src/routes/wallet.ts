import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { gameResults, giftSends, ledger, users } from "../db/schema.js";
import { HttpError } from "../lib/errors.js";
import { ago } from "../lib/format.js";
import { COIN_PACKS, GIFTS, GOLD_VALUE_NGN } from "../lib/gifts.js";
import { startUpload, UPLOAD_KINDS, type UploadKind } from "../lib/uploads.js";
import { peopleByIds } from "../lib/views.js";
import { addCoins, announceWallet } from "../lib/wallet.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { pastLives } from "./lives.js";
import { RANKED_GAMES } from "./games.js";

const since = (interval: string) => sql`now() - ${interval}::interval`;

export function walletRoutes() {
  const router = Router();
  router.use(requireAuth);

  router.get("/", async (req, res) => {
    const me = currentUserId(req);
    const [user] = await db.select().from(users).where(eq(users.id, me));
    if (!user) throw new HttpError(401, "unauthenticated", "Sign in again");
    const earned = (interval: string) =>
      sql<number>`coalesce(sum(${ledger.amount}) filter (where ${ledger.createdAt} >= ${since(interval)}), 0)::int`;
    const [totals] = await db
      .select({ today: earned("1 day"), week: earned("7 days"), month: earned("30 days") })
      .from(ledger)
      .where(and(eq(ledger.userId, me), eq(ledger.currency, "stars"), gt(ledger.amount, 0)));
    const bySource = await db
      .select({ source: ledger.source, stars: sql<number>`sum(${ledger.amount})::int` })
      .from(ledger)
      .where(and(eq(ledger.userId, me), eq(ledger.currency, "stars"), gt(ledger.amount, 0), gte(ledger.createdAt, since("30 days"))))
      .groupBy(ledger.source);
    const [gifters] = await db
      .select({ n: sql<number>`count(distinct ${giftSends.fromId})::int` })
      .from(giftSends)
      .where(and(eq(giftSends.toId, me), gte(giftSends.createdAt, since("30 days"))));
    const history = await db.select().from(ledger).where(eq(ledger.userId, me)).orderBy(desc(ledger.createdAt)).limit(60);
    const source = (name: string) => bySource.find((s) => s.source === name)?.stars ?? 0;
    res.json({
      coins: user.coins,
      stars: user.stars,
      starsTotal: user.starsTotal,
      starValue: GOLD_VALUE_NGN,
      creatorShare: config.CREATOR_SHARE,
      testTopup: config.TEST_TOPUP === "on",
      packs: COIN_PACKS,
      earnings: {
        today: totals?.today ?? 0,
        week: totals?.week ?? 0,
        month: totals?.month ?? 0,
        all: user.starsTotal,
        gifters: gifters?.n ?? 0,
        sources: [
          { key: "live_gift", label: "Gifts in lives", stars: source("live_gift") },
          { key: "ticket", label: "Event tickets", stars: source("ticket") },
          { key: "house", label: "House members", stars: source("house") },
          { key: "dm_gift", label: "Message gifts", stars: source("dm_gift") },
        ],
      },
      history: history.map((h) => ({ id: h.id, label: h.label, amount: h.amount, currency: h.currency, time: ago(h.createdAt) })),
      lives: await pastLives(me, 10),
    });
  });

  /** Test builds only: free coins, until in-app purchase is connected. */
  router.post("/topup", async (req, res) => {
    if (config.TEST_TOPUP !== "on") throw new HttpError(403, "topup_off", "Buying coins isn't available yet");
    const { pack } = z.object({ pack: z.string() }).parse(req.body);
    const chosen = COIN_PACKS.find((p) => p.id === pack);
    if (!chosen) throw new HttpError(400, "bad_pack", "That pack doesn't exist");
    const me = currentUserId(req);
    const amount = chosen.coins + ("bonus" in chosen ? chosen.bonus : 0);
    const coins = await db.transaction((tx) => addCoins(tx, me, amount, "topup", `Top up · ${chosen.coins.toLocaleString()} coins (test)`));
    announceWallet(me, { coins });
    res.json({ coins });
  });

  return router;
}

export function catalogRoutes() {
  const router = Router();
  router.get("/gifts", (_req, res) => void res.json({ gifts: GIFTS }));
  return router;
}

/** Top hosts by Stars earned and top gifters by coins sent, like Bigo's rankings. */
export function rankingRoutes() {
  const router = Router();
  router.get("/", async (req, res) => {
    const type = req.query.type === "gifters" ? "gifters" : req.query.type === "games" ? "games" : "hosts";
    const period = ["day", "week", "all"].includes(String(req.query.period)) ? String(req.query.period) : "week";
    const window = period === "day" ? since("1 day") : period === "week" ? since("7 days") : sql`'epoch'::timestamptz`;
    if (type === "games") {
      // Most wins; fewer games played breaks a tie. ?game= narrows it to one game.
      const game = RANKED_GAMES.find((g) => g === req.query.game);
      const wins = sql<number>`(count(*) filter (where ${gameResults.result} = 'win'))::int`;
      const games = await db
        .select({ id: gameResults.userId, score: wins, played: sql<number>`count(*)::int` })
        .from(gameResults)
        // Games that were taken out of the app don't count any more.
        .where(and(gte(gameResults.createdAt, window), game ? eq(gameResults.game, game) : inArray(gameResults.game, [...RANKED_GAMES])))
        .groupBy(gameResults.userId)
        .having(sql`count(*) filter (where ${gameResults.result} = 'win') > 0`)
        .orderBy(desc(wins), sql`count(*)`)
        .limit(50);
      const people = await peopleByIds(games.map((r) => r.id));
      return void res.json({
        type,
        period,
        game: game ?? null,
        games: RANKED_GAMES,
        rows: games.filter((r) => people.has(r.id)).map((r, i) => ({ rank: i + 1, person: people.get(r.id)!, score: r.score, played: r.played })),
      });
    }
    const rows =
      type === "hosts"
        ? await db
            .select({ id: giftSends.toId, score: sql<number>`sum(${giftSends.coins})::int` })
            .from(giftSends)
            .where(gte(giftSends.createdAt, window))
            .groupBy(giftSends.toId)
            .orderBy(desc(sql`sum(${giftSends.coins})`))
            .limit(50)
        : await db
            .select({ id: giftSends.fromId, score: sql<number>`sum(${giftSends.coins})::int` })
            .from(giftSends)
            .where(gte(giftSends.createdAt, window))
            .groupBy(giftSends.fromId)
            .orderBy(desc(sql`sum(${giftSends.coins})`))
            .limit(50);
    const people = await peopleByIds(rows.map((r) => r.id));
    res.json({
      type,
      period,
      rows: rows.filter((r) => people.has(r.id)).map((r, i) => ({ rank: i + 1, person: people.get(r.id)!, score: r.score })),
    });
  });
  return router;
}

export function uploadRoutes() {
  const router = Router();
  router.post("/", requireAuth, async (req, res) => {
    const body = z
      .object({
        kind: z.enum(Object.keys(UPLOAD_KINDS) as [UploadKind, ...UploadKind[]]),
        contentType: z.string(),
        size: z.number().int().positive(),
      })
      .parse(req.body);
    res.json(await startUpload(currentUserId(req), body.kind, body.contentType, body.size));
  });
  return router;
}
