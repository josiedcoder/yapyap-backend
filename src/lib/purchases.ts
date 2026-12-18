import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { ledger, purchases, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { COIN_PACKS } from "./gifts.js";
import { grantMonthlyCoins } from "./premium.js";
import { addCoins, announceWallet } from "./wallet.js";

// In-app purchases come through RevenueCat: the app buys from the App Store or Google Play
// with the person's YapLive id as its RevenueCat user id, and RevenueCat tells us by webhook.
// Coin packs are consumables ("yaplive.coins.1200"); Premium is a monthly subscription.

export const purchasesOn = () => !!config.REVENUECAT_WEBHOOK_AUTH;

export const coinProductId = (coins: number) => `${config.COIN_PRODUCT_PREFIX}${coins}`;

/** The coin pack a store product is, if it is one. */
export function packOf(productId: string) {
  return COIN_PACKS.find((p) => coinProductId(p.coins) === productId) ?? null;
}

const packCoins = (p: (typeof COIN_PACKS)[number]) => p.coins + ("bonus" in p ? p.bonus : 0);

/** Google Play subscriptions are reported as "<subscription>:<base plan>". */
function isPremium(productId: string, entitlements: string[] | null | undefined) {
  return (entitlements ?? []).includes(config.REVENUECAT_PREMIUM_ENTITLEMENT) || productId.split(":")[0] === config.PREMIUM_PRODUCT_ID;
}

/** Checks the webhook's Authorization header against REVENUECAT_WEBHOOK_AUTH. */
export function webhookAuthorized(header: string | undefined) {
  const expected = config.REVENUECAT_WEBHOOK_AUTH;
  if (!expected || !header) return false;
  // Accept the value as set in RevenueCat, with or without "Bearer ".
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(expected.replace(/^Bearer\s+/i, ""));
  return given.length === want.length && timingSafeEqual(given, want);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The YapLive account behind a RevenueCat user: its current id, first id, or any alias. */
async function userFor(ids: (string | null | undefined)[]) {
  const candidates = [...new Set(ids.filter((id): id is string => !!id && UUID.test(id)))];
  if (!candidates.length) return null;
  const found = await db.select({ id: users.id }).from(users).where(inArray(users.id, candidates));
  const have = new Set(found.map((u) => u.id));
  return candidates.find((id) => have.has(id)) ?? null;
}

type Credit = { userId: string; transactionId: string; productId: string; store?: string | null; sandbox: boolean };

/** Credits a coin pack once per store transaction. Returns the new balance, or null if already credited. */
export async function creditCoins(c: Credit) {
  const pack = packOf(c.productId);
  if (!pack) return null;
  const amount = packCoins(pack);
  const coins = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(purchases)
      .values({ userId: c.userId, transactionId: c.transactionId, productId: c.productId, kind: "coins", coins: amount, store: c.store ?? null, sandbox: c.sandbox })
      .onConflictDoNothing()
      .returning({ id: purchases.id });
    if (!row) return null;
    const bonus = "bonus" in pack ? ` + ${pack.bonus} bonus` : "";
    return addCoins(tx, c.userId, amount, "purchase", `Bought ${pack.coins.toLocaleString()} coins${bonus}${c.sandbox ? " (test)" : ""}`);
  });
  if (coins !== null) announceWallet(c.userId, { coins });
  return coins;
}

/** Takes back a refunded coin pack (as much as is left; coins already spent stay spent). */
async function refundCoins(transactionId: string) {
  const result = await db.transaction(async (tx) => {
    const [p] = await tx
      .update(purchases)
      .set({ refundedAt: sql`now()` })
      .where(and(eq(purchases.transactionId, transactionId), eq(purchases.kind, "coins"), isNull(purchases.refundedAt)))
      .returning();
    if (!p) return null;
    const [before] = await tx.select({ coins: users.coins }).from(users).where(eq(users.id, p.userId)).for("update");
    const take = Math.min(p.coins, before?.coins ?? 0);
    const [row] = await tx
      .update(users)
      .set({ coins: sql`${users.coins} - ${take}` })
      .where(eq(users.id, p.userId))
      .returning({ coins: users.coins });
    if (take > 0) await tx.insert(ledger).values({ userId: p.userId, currency: "coins", amount: -take, source: "refund", label: "Refunded coin purchase" });
    return { userId: p.userId, coins: row?.coins ?? 0 };
  });
  if (result) announceWallet(result.userId, { coins: result.coins });
}

/** Premium runs until the store's expiry (never shortening time already given). */
async function extendPremium(userId: string, until: Date) {
  if (until.getTime() <= Date.now()) return;
  await db
    .update(users)
    .set({ premiumUntil: sql`greatest(coalesce(${users.premiumUntil}, now()), ${until.toISOString()}::timestamptz)` })
    .where(eq(users.id, userId));
  await grantMonthlyCoins(userId);
}

async function endPremium(userId: string, at: Date) {
  await db
    .update(users)
    .set({ premiumUntil: sql`least(${users.premiumUntil}, ${at.toISOString()}::timestamptz)` })
    .where(eq(users.id, userId));
}

async function recordPremium(c: Credit) {
  await db
    .insert(purchases)
    .values({ userId: c.userId, transactionId: c.transactionId, productId: c.productId, kind: "premium", store: c.store ?? null, sandbox: c.sandbox })
    .onConflictDoNothing();
}

export type RevenueCatEvent = {
  type: string;
  id?: string;
  app_user_id?: string | null;
  original_app_user_id?: string | null;
  aliases?: string[] | null;
  product_id?: string | null;
  entitlement_ids?: string[] | null;
  expiration_at_ms?: number | null;
  environment?: "SANDBOX" | "PRODUCTION";
  store?: string | null;
  transaction_id?: string | null;
  cancel_reason?: string | null;
};

const PREMIUM_ON = new Set(["INITIAL_PURCHASE", "RENEWAL", "UNCANCELLATION", "PRODUCT_CHANGE", "SUBSCRIPTION_EXTENDED", "TEMPORARY_ENTITLEMENT_GRANT", "REFUND_REVERSED"]);

/** Applies one webhook event. Safe to repeat: RevenueCat delivers at least once. */
export async function handleRevenueCatEvent(e: RevenueCatEvent) {
  if (e.type === "TEST") return "test";
  const sandbox = e.environment === "SANDBOX";
  if (sandbox && config.REVENUECAT_SANDBOX === "off") return "sandbox_ignored";
  const productId = e.product_id ?? "";
  const userId = await userFor([e.app_user_id, e.original_app_user_id, ...(e.aliases ?? [])]);
  if (!userId || !productId) {
    logger.warn({ type: e.type, event: e.id }, "purchase event for no known account");
    return "no_user";
  }
  const credit: Credit = { userId, transactionId: e.transaction_id ?? `${e.id}`, productId, store: e.store, sandbox };
  const premium = isPremium(productId, e.entitlement_ids);
  const expires = e.expiration_at_ms ? new Date(e.expiration_at_ms) : null;

  if (!premium && packOf(productId)) {
    if (e.type === "NON_RENEWING_PURCHASE" || e.type === "INITIAL_PURCHASE") {
      await creditCoins(credit);
      return "coins";
    }
    if (e.type === "CANCELLATION" && e.transaction_id) {
      await refundCoins(e.transaction_id);
      return "coins_refunded";
    }
    return "ignored";
  }
  if (premium) {
    if (PREMIUM_ON.has(e.type) && expires) {
      await recordPremium(credit);
      await extendPremium(userId, expires);
      return "premium";
    }
    // A refund ends Premium now; turning off renewal (other cancel reasons) lets it run out.
    if (e.type === "CANCELLATION" && e.cancel_reason === "CUSTOMER_SUPPORT") {
      await endPremium(userId, new Date());
      return "premium_refunded";
    }
    if (e.type === "EXPIRATION") {
      await endPremium(userId, expires && expires.getTime() < Date.now() ? expires : new Date());
      return "premium_ended";
    }
  }
  return "ignored";
}

type Subscriber = {
  subscriber?: {
    entitlements?: Record<string, { expires_date: string | null; product_identifier?: string }>;
    non_subscriptions?: Record<string, { id: string; store_transaction_id?: string; is_sandbox?: boolean; store?: string }[]>;
  };
};

/**
 * Right after a purchase the app asks us to check, so coins show up before the webhook lands.
 * Reads the person's purchases from RevenueCat (needs REVENUECAT_SECRET_KEY) and credits any
 * we haven't seen; the webhook then finds them already credited.
 */
export async function syncPurchases(userId: string) {
  if (!config.REVENUECAT_SECRET_KEY) return false;
  const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${config.REVENUECAT_SECRET_KEY}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    logger.warn({ status: res.status }, "RevenueCat subscriber lookup failed");
    return false;
  }
  const body = (await res.json()) as Subscriber;
  const allowSandbox = config.REVENUECAT_SANDBOX === "on";
  for (const [productId, list] of Object.entries(body.subscriber?.non_subscriptions ?? {})) {
    if (!packOf(productId)) continue;
    for (const p of list) {
      if (p.is_sandbox && !allowSandbox) continue;
      await creditCoins({ userId, transactionId: p.store_transaction_id ?? p.id, productId, store: p.store, sandbox: !!p.is_sandbox });
    }
  }
  const ent = body.subscriber?.entitlements?.[config.REVENUECAT_PREMIUM_ENTITLEMENT];
  if (ent?.expires_date) await extendPremium(userId, new Date(ent.expires_date));
  return true;
}
