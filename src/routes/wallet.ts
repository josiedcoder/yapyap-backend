import { and, desc, eq, gt, gte, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { memo } from "../lib/memo.js";
import { db } from "../db/client.js";
import {
  giftSends,
  ledger,
  payoutMethods,
  payouts,
  users,
} from "../db/schema.js";
import { HttpError } from "../lib/errors.js";
import {
  payoutLabel,
  payoutMethodSchema,
  type PayoutMethod,
} from "../lib/payouts.js";
import { ago } from "../lib/format.js";
import { COIN_PACKS, GIFTS, GOLD_VALUE_NGN } from "../lib/gifts.js";
import { startUpload, UPLOAD_KINDS, type UploadKind } from "../lib/uploads.js";
import { addCoins, announceWallet } from "../lib/wallet.js";
import {
  coinProductId,
  handleRevenueCatEvent,
  purchasesOn,
  syncPurchases,
  webhookAuthorized,
  type RevenueCatEvent,
} from "../lib/purchases.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { board, type Period } from "../lib/ranks.js";
import { pastLives } from "./lives.js";
import { RANKED_GAMES } from "./games.js";

const since = (interval: string) => sql`now() - ${interval}::interval`;

export function walletRoutes() {
  const router = Router();
  router.use(requireAuth);

  router.get("/", async (req, res) => {
    const me = currentUserId(req);
    // Catches purchases a webhook missed, at most once a minute; new coins arrive over the socket.
    void redis
      .set(key("purchase-check", me), "1", { NX: true, EX: 60 })
      .then((first) => (first ? syncPurchases(me) : false))
      .catch((err) => logger.warn({ err }, "background purchase check failed"));
    const [user] = await db.select().from(users).where(eq(users.id, me));
    if (!user) throw new HttpError(401, "unauthenticated", "Sign in again");
    const earned = (interval: string) =>
      sql<number>`coalesce(sum(${ledger.amount}) filter (where ${ledger.createdAt} >= ${since(interval)}), 0)::int`;
    const [totals] = await db
      .select({
        today: earned("1 day"),
        week: earned("7 days"),
        month: earned("30 days"),
      })
      .from(ledger)
      .where(
        and(
          eq(ledger.userId, me),
          eq(ledger.currency, "stars"),
          gt(ledger.amount, 0),
        ),
      );
    const bySource = await db
      .select({
        source: ledger.source,
        stars: sql<number>`sum(${ledger.amount})::int`,
      })
      .from(ledger)
      .where(
        and(
          eq(ledger.userId, me),
          eq(ledger.currency, "stars"),
          gt(ledger.amount, 0),
          gte(ledger.createdAt, since("30 days")),
        ),
      )
      .groupBy(ledger.source);
    const [gifters] = await db
      .select({ n: sql<number>`count(distinct ${giftSends.fromId})::int` })
      .from(giftSends)
      .where(
        and(eq(giftSends.toId, me), gte(giftSends.createdAt, since("30 days"))),
      );
    const history = await db
      .select()
      .from(ledger)
      .where(eq(ledger.userId, me))
      .orderBy(desc(ledger.createdAt))
      .limit(60);
    const source = (name: string) =>
      bySource.find((s) => s.source === name)?.stars ?? 0;
    res.json({
      coins: user.coins,
      bonusCoins: user.bonusCoins,
      stars: user.stars,
      starsTotal: user.starsTotal,
      starValue: GOLD_VALUE_NGN,
      creatorShare: config.CREATOR_SHARE,
      testTopup: config.TEST_TOPUP === "on",
      packs: COIN_PACKS.map((p) => ({ ...p, product: coinProductId(p.coins) })),
      /** App Store / Google Play purchases through RevenueCat. */
      store: {
        on: purchasesOn(),
        premiumProduct: config.PREMIUM_PRODUCT_ID,
        premiumEntitlement: config.REVENUECAT_PREMIUM_ENTITLEMENT,
      },
      earnings: {
        today: totals?.today ?? 0,
        week: totals?.week ?? 0,
        month: totals?.month ?? 0,
        all: user.starsTotal,
        gifters: gifters?.n ?? 0,
        sources: [
          {
            key: "live_gift",
            label: "Gifts in lives",
            stars: source("live_gift"),
          },
          { key: "ticket", label: "Event tickets", stars: source("ticket") },
          { key: "house", label: "House members", stars: source("house") },
          { key: "dm_gift", label: "Message gifts", stars: source("dm_gift") },
        ],
      },
      history: history.map((h) => ({
        id: h.id,
        label: h.label,
        amount: h.amount,
        currency: h.currency,
        time: ago(h.createdAt),
      })),
      lives: await pastLives(me, 10),
    });
  });

  /** After a store purchase: credit it now rather than waiting for RevenueCat's webhook. */
  router.post("/purchases/sync", async (req, res) => {
    const me = currentUserId(req);
    let checked = false;
    try {
      checked = await syncPurchases(me);
    } catch (err) {
      logger.warn({ err }, "purchase sync failed");
    }
    const [user] = await db
      .select({ coins: users.coins, premiumUntil: users.premiumUntil })
      .from(users)
      .where(eq(users.id, me));
    res.json({
      checked,
      coins: user?.coins ?? 0,
      premium: !!user?.premiumUntil && user.premiumUntil > new Date(),
    });
  });

  /** Test builds only: free coins, until in-app purchase is connected. */
  router.post("/topup", async (req, res) => {
    if (config.TEST_TOPUP !== "on")
      throw new HttpError(403, "topup_off", "Buying coins isn't available yet");
    const { pack } = z.object({ pack: z.string() }).parse(req.body);
    const chosen = COIN_PACKS.find((p) => p.id === pack);
    if (!chosen)
      throw new HttpError(400, "bad_pack", "That pack doesn't exist");
    const me = currentUserId(req);
    const amount = chosen.coins + ("bonus" in chosen ? chosen.bonus : 0);
    const coins = await db.transaction((tx) =>
      addCoins(
        tx,
        me,
        amount,
        "topup",
        `Top up · ${chosen.coins.toLocaleString()} coins (test)`,
      ),
    );
    announceWallet(me, { coins });
    res.json({ coins });
  });

  // ---------- Cash out ----------

  const payoutView = async (me: string) => {
    const [method] = await db
      .select()
      .from(payoutMethods)
      .where(eq(payoutMethods.userId, me));
    const recent = await db
      .select()
      .from(payouts)
      .where(eq(payouts.userId, me))
      .orderBy(desc(payouts.createdAt))
      .limit(20);
    return {
      open: config.CASHOUT === "on",
      minGold: config.CASHOUT_MIN_GOLD,
      goldValue: GOLD_VALUE_NGN,
      method: method
        ? {
            type: method.type,
            country: method.country,
            bankName: method.bankName,
            accountNumber: method.accountNumber,
            accountName: method.accountName,
            network: method.network,
            address: method.address,
            email: method.email,
            label: payoutLabel(method),
          }
        : null,
      payouts: recent.map((p) => ({
        id: p.id,
        gold: p.gold,
        valueNgn: p.valueNgn,
        label: payoutLabel(p.method as PayoutMethod),
        status: p.status,
        time: ago(p.createdAt),
      })),
    };
  };

  /** Your payout method and past cash-outs. */
  router.get("/payout", async (req, res) => {
    res.json(await payoutView(currentUserId(req)));
  });

  /** Sets where your Gold is paid: a bank (listed banks for the countries we know), USDT, or PayPal. */
  router.put("/payout-method", async (req, res) => {
    const me = currentUserId(req);
    const m = payoutMethodSchema.parse(req.body);
    const row = {
      type: m.type,
      country: m.type === "bank" ? m.country : null,
      bankName: m.type === "bank" ? m.bankName : null,
      accountNumber: m.type === "bank" ? m.accountNumber : null,
      accountName: m.type === "bank" ? m.accountName : null,
      network: m.type === "crypto" ? m.network : null,
      address: m.type === "crypto" ? m.address : null,
      email: m.type === "paypal" ? m.email : null,
      updatedAt: new Date(),
    };
    await db
      .insert(payoutMethods)
      .values({ userId: me, ...row })
      .onConflictDoUpdate({ target: payoutMethods.userId, set: row });
    res.json(await payoutView(me));
  });

  /** Asks to be paid: the Gold comes off now and is paid out by hand. One request at a time. */
  router.post("/cashout", async (req, res) => {
    if (config.CASHOUT !== "on")
      throw new HttpError(
        403,
        "cashout_off",
        "Cashing out opens soon. Your Gold is safe.",
      );
    const me = currentUserId(req);
    const { gold } = z
      .object({
        gold: z
          .number()
          .int()
          .min(
            config.CASHOUT_MIN_GOLD,
            `You can cash out from ${config.CASHOUT_MIN_GOLD.toLocaleString()} Gold`,
          ),
      })
      .parse(req.body);
    const [method] = await db
      .select()
      .from(payoutMethods)
      .where(eq(payoutMethods.userId, me));
    if (!method)
      throw new HttpError(
        400,
        "no_payout_method",
        "Add where to send your money first",
      );
    const snapshot = {
      type: method.type,
      country: method.country,
      bankName: method.bankName,
      accountNumber: method.accountNumber,
      accountName: method.accountName,
      network: method.network,
      address: method.address,
      email: method.email,
    };
    const pendingError = () =>
      new HttpError(
        409,
        "cashout_pending",
        "Your last cash-out is still on its way. You can ask again once it’s paid.",
      );
    const stars = await db
      .transaction(async (tx) => {
        const [waiting] = await tx
          .select({ id: payouts.id })
          .from(payouts)
          .where(and(eq(payouts.userId, me), eq(payouts.status, "pending")));
        if (waiting) throw pendingError();
        const [left] = await tx
          .update(users)
          .set({ stars: sql`${users.stars} - ${gold}` })
          .where(and(eq(users.id, me), gte(users.stars, gold)))
          .returning({ stars: users.stars });
        if (!left)
          throw new HttpError(
            400,
            "not_enough_gold",
            "You don’t have that much Gold",
          );
        await tx
          .insert(payouts)
          .values({
            userId: me,
            gold,
            valueNgn: Math.floor(gold * GOLD_VALUE_NGN),
            method: snapshot,
          });
        await tx
          .insert(ledger)
          .values({
            userId: me,
            currency: "stars",
            amount: -gold,
            source: "cashout",
            label: `Cash out to ${payoutLabel(method)}`,
          });
        return left.stars;
      })
      .catch((err: unknown) => {
        // Two requests at once: the database lets only one wait (payouts_one_pending_idx).
        const code =
          (err as { code?: string; cause?: { code?: string } }).code ??
          (err as { cause?: { code?: string } }).cause?.code;
        throw code === "23505" ? pendingError() : err;
      });
    announceWallet(me, { stars });
    logger.info({ user: me, gold }, "cash-out requested");
    res.json(await payoutView(me));
  });

  return router;
}

/** RevenueCat's webhook: purchases, renewals, refunds. */
export function purchaseRoutes() {
  const router = Router();
  router.post("/revenuecat", async (req, res) => {
    if (!purchasesOn())
      throw new HttpError(503, "purchases_off", "Purchases aren't set up");
    if (!webhookAuthorized(req.get("authorization")))
      throw new HttpError(401, "unauthorized", "Bad authorization");
    const event = (req.body as { event?: RevenueCatEvent } | undefined)?.event;
    if (!event?.type) throw new HttpError(400, "bad_event", "No event");
    const outcome = await handleRevenueCatEvent(event);
    logger.info(
      { type: event.type, event: event.id, outcome },
      "purchase event",
    );
    res.json({ ok: true, outcome });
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
    const type =
      req.query.type === "gifters"
        ? "gifters"
        : req.query.type === "games"
          ? "games"
          : "hosts";
    const period = (
      ["day", "week", "all"].includes(String(req.query.period))
        ? String(req.query.period)
        : "week"
    ) as Period;
    if (type === "games") {
      const game = RANKED_GAMES.find((g) => g === req.query.game);
      const rows = await memo(`rank:games:${period}:${game ?? ""}`, 30_000, () => board("games", period, game));
      return void res.json({
        type,
        period,
        game: game ?? null,
        games: RANKED_GAMES,
        rows,
      });
    }
    const rows = await memo(`rank:${type}:${period}`, 30_000, () => board(type, period));
    res.json({
      type,
      period,
      rows: rows.map(({ played: _played, ...r }) => r),
    });
  });
  return router;
}

export function uploadRoutes() {
  const router = Router();
  router.post("/", requireAuth, async (req, res) => {
    const body = z
      .object({
        kind: z.enum(
          Object.keys(UPLOAD_KINDS) as [UploadKind, ...UploadKind[]],
        ),
        contentType: z.string(),
        size: z.number().int().positive(),
      })
      .parse(req.body);
    res.json(
      await startUpload(
        currentUserId(req),
        body.kind,
        body.contentType,
        body.size,
      ),
    );
  });
  return router;
}
