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

// RevenueCat's v2 API names products and entitlements by its own ids; these turn them into
// store product ids (yaplive.coins.1200) and entitlement keys (premium). They never change.
const storeIds = new Map<string, string>();
const entitlementKeys = new Map<string, string>();

async function rc<T>(path: string): Promise<T | null> {
  const res = await fetch(`https://api.revenuecat.com/v2/projects/${config.REVENUECAT_PROJECT_ID}${path}`, {
    headers: { Authorization: `Bearer ${config.REVENUECAT_SECRET_KEY}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`RevenueCat ${res.status} on ${path.split("/")[1]}`);
  return (await res.json()) as T;
}

async function storeIdOf(productId: string) {
  if (!storeIds.has(productId)) {
    const p = await rc<{ store_identifier?: string }>(`/products/${encodeURIComponent(productId)}`);
    if (p?.store_identifier) storeIds.set(productId, p.store_identifier);
  }
  return storeIds.get(productId) ?? null;
}

async function entitlementKeyOf(entitlementId: string) {
  if (!entitlementKeys.has(entitlementId)) {
    const e = await rc<{ lookup_key?: string }>(`/entitlements/${encodeURIComponent(entitlementId)}`);
    if (e?.lookup_key) entitlementKeys.set(entitlementId, e.lookup_key);
  }
  return entitlementKeys.get(entitlementId) ?? null;
}

type RcPurchase = { id: string; product_id: string; status: string; environment: string; store?: string; store_purchase_identifier?: string | null };
type RcEntitlement = { entitlement_id: string; expires_at: number | null };

/**
 * Right after a purchase the app asks us to check, so coins show up before the webhook lands;
 * opening the wallet checks too, which catches anything a webhook missed. Reads the person's
 * purchases from RevenueCat and credits any we haven't seen (the store transaction id is the
 * same one the webhook sends, so nothing is credited twice).
 */
export async function syncPurchases(userId: string) {
  if (!config.REVENUECAT_SECRET_KEY) return false;
  const customer = `/customers/${encodeURIComponent(userId)}`;
  try {
    const [bought, active] = await Promise.all([
      rc<{ items: RcPurchase[] }>(`${customer}/purchases?limit=100`),
      rc<{ items: RcEntitlement[] }>(`${customer}/active_entitlements`),
    ]);
    const allowSandbox = config.REVENUECAT_SANDBOX === "on";
    for (const p of bought?.items ?? []) {
      if (p.status !== "owned") continue;
      const sandbox = p.environment === "sandbox";
      if (sandbox && !allowSandbox) continue;
      const productId = await storeIdOf(p.product_id);
      if (!productId || !packOf(productId)) continue;
      await creditCoins({ userId, transactionId: p.store_purchase_identifier ?? p.id, productId, store: p.store, sandbox });
    }
    for (const e of active?.items ?? []) {
      if (!e.expires_at) continue;
      if ((await entitlementKeyOf(e.entitlement_id)) === config.REVENUECAT_PREMIUM_ENTITLEMENT) await extendPremium(userId, new Date(e.expires_at));
    }
    return true;
  } catch (err) {
    logger.warn({ err }, "RevenueCat purchase check failed");
    return false;
  }
}
