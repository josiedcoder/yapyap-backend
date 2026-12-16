import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { ledger, users } from "../db/schema.js";
import { isPremium, monthStart } from "./chats.js";
import { HttpError } from "./errors.js";
import { announceWallet } from "./wallet.js";

// Premium ($4.99/month): unlimited new chats, a badge, profile visitors, monthly coins, a gold
// entrance in lives, a weekly Discover boost with extra filters, Premium-only gifts, and chat
// requests shown first.

export const premiumRequired = () =>
  new HttpError(403, "premium_required", "This is part of YapLive Premium.");

export async function requirePremium(userId: string) {
  if (!(await isPremium(userId))) throw premiumRequired();
}

/** Gives this month's Premium coins once. Safe to call on every app open. */
export async function grantMonthlyCoins(userId: string) {
  if (!config.PREMIUM_MONTHLY_COINS) return;
  const amount = config.PREMIUM_MONTHLY_COINS;
  const coins = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(users)
      .set({ coins: sql`${users.coins} + ${amount}`, premiumCoinsAt: sql`now()` })
      .where(
        and(
          eq(users.id, userId),
          gt(users.premiumUntil, sql`now()`),
          or(isNull(users.premiumCoinsAt), lt(users.premiumCoinsAt, monthStart)),
        ),
      )
      .returning({ coins: users.coins });
    if (!row) return null;
    await tx.insert(ledger).values({ userId, currency: "coins", amount, source: "premium", label: `Premium coins · ${amount}` });
    return row.coins;
  });
  if (coins !== null) announceWallet(userId, { coins });
}

/** Boost state: on until `until`; the next one can start at `nextAt`. */
export function boostOf(until: Date | null) {
  const now = Date.now();
  if (!until) return { on: false, until: null, nextAt: null };
  const started = until.getTime() - config.BOOST_MINUTES * 60_000;
  const next = started + config.BOOST_EVERY_DAYS * 86_400_000;
  return {
    on: until.getTime() > now,
    until: until.toISOString(),
    nextAt: next > now ? new Date(next).toISOString() : null,
  };
}

/** Starts a Discover boost, if the last one began at least BOOST_EVERY_DAYS ago. */
export async function startBoost(userId: string) {
  await requirePremium(userId);
  const [row] = await db
    .update(users)
    .set({ boostUntil: sql`now() + make_interval(mins => ${config.BOOST_MINUTES})` })
    .where(
      and(
        eq(users.id, userId),
        or(
          isNull(users.boostUntil),
          lt(users.boostUntil, sql`now() - make_interval(days => ${config.BOOST_EVERY_DAYS}) + make_interval(mins => ${config.BOOST_MINUTES})`),
        ),
      ),
    )
    .returning({ boostUntil: users.boostUntil });
  if (row) return boostOf(row.boostUntil);
  const [u] = await db.select({ boostUntil: users.boostUntil }).from(users).where(eq(users.id, userId));
  const state = boostOf(u?.boostUntil ?? null);
  if (state.on) return state;
  const when = state.nextAt ? new Date(state.nextAt).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "Africa/Lagos" }) : "soon";
  throw new HttpError(429, "boost_wait", `You can boost once a week. Your next boost is ready ${when}.`);
}
