import { eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { ledger, users } from "../db/schema.js";
import { publish, rooms } from "../realtime/publish.js";
import { HttpError } from "./errors.js";

/** Takes coins, or refuses with 402 when there aren't enough. Inside a transaction. */
export async function spendCoins(tx: Tx, userId: string, amount: number, source: string, label: string) {
  const [row] = await tx
    .update(users)
    .set({ coins: sql`${users.coins} - ${amount}`, coinsSpent: sql`${users.coinsSpent} + ${amount}` })
    .where(sql`${users.id} = ${userId} and ${users.coins} >= ${amount}`)
    .returning({ coins: users.coins });
  if (!row) throw new HttpError(402, "not_enough_coins", "You don't have enough coins. Top up in your wallet.");
  await tx.insert(ledger).values({ userId, currency: "coins", amount: -amount, source, label });
  return row.coins;
}

export async function addCoins(tx: Tx, userId: string, amount: number, source: string, label: string) {
  const [row] = await tx
    .update(users)
    .set({ coins: sql`${users.coins} + ${amount}` })
    .where(eq(users.id, userId))
    .returning({ coins: users.coins });
  await tx.insert(ledger).values({ userId, currency: "coins", amount, source, label });
  return row?.coins ?? 0;
}

/** Credits earnings: one Star per coin spent on the earner. */
export async function earnStars(tx: Tx, userId: string, amount: number, source: string, label: string) {
  const [row] = await tx
    .update(users)
    .set({ stars: sql`${users.stars} + ${amount}`, starsTotal: sql`${users.starsTotal} + ${amount}` })
    .where(eq(users.id, userId))
    .returning({ stars: users.stars, starsTotal: users.starsTotal });
  await tx.insert(ledger).values({ userId, currency: "stars", amount, source, label });
  return row;
}

/** Tells the person's devices their balances changed. Call after the transaction commits. */
export function announceWallet(userId: string, balances: { coins?: number; stars?: number; bonusCoins?: number }) {
  publish(rooms.user(userId), "wallet", balances);
}

/**
 * Pays for a gift: bonus coins first, then coins. Refuses with 402 when both together aren't
 * enough. Only the coins part counts as coins spent (the wealth score and level).
 */
export async function spendForGift(tx: Tx, userId: string, amount: number, source: string, label: string) {
  const [u] = await tx.select({ coins: users.coins, bonus: users.bonusCoins }).from(users).where(eq(users.id, userId)).for("update");
  if (!u || u.coins + u.bonus < amount) throw new HttpError(402, "not_enough_coins", "You don't have enough coins. Top up in your wallet.");
  const fromBonus = Math.min(u.bonus, amount);
  const fromCoins = amount - fromBonus;
  const [row] = await tx
    .update(users)
    .set({
      coins: sql`${users.coins} - ${fromCoins}`,
      bonusCoins: sql`${users.bonusCoins} - ${fromBonus}`,
      coinsSpent: sql`${users.coinsSpent} + ${fromCoins}`,
    })
    .where(eq(users.id, userId))
    .returning({ coins: users.coins, bonusCoins: users.bonusCoins });
  if (fromCoins) await tx.insert(ledger).values({ userId, currency: "coins", amount: -fromCoins, source, label });
  if (fromBonus) await tx.insert(ledger).values({ userId, currency: "bonus", amount: -fromBonus, source, label });
  return { coins: row!.coins, bonusCoins: row!.bonusCoins, fromCoins, fromBonus };
}

/**
 * Credits a gift to who got it: Gold for the part paid in coins, charm (starsTotal) for all
 * of it. The bonus-coin part can't be cashed out.
 */
export async function earnFromGift(tx: Tx, userId: string, paid: { fromCoins: number; fromBonus: number }, source: string, label: string) {
  if (paid.fromBonus) {
    await tx.update(users).set({ starsTotal: sql`${users.starsTotal} + ${paid.fromBonus}` }).where(eq(users.id, userId));
  }
  if (paid.fromCoins) return earnStars(tx, userId, paid.fromCoins, source, label);
  const [row] = await tx.select({ stars: users.stars, starsTotal: users.starsTotal }).from(users).where(eq(users.id, userId));
  return row;
}

/** Daily rewards: bonus coins and XP. */
export async function addBonus(tx: Tx, userId: string, bonus: number, xp: number, source: string, label: string) {
  const [row] = await tx
    .update(users)
    .set({ bonusCoins: sql`${users.bonusCoins} + ${bonus}`, xp: sql`${users.xp} + ${xp}` })
    .where(eq(users.id, userId))
    .returning({ bonusCoins: users.bonusCoins, xp: users.xp, coinsSpent: users.coinsSpent });
  if (bonus) await tx.insert(ledger).values({ userId, currency: "bonus", amount: bonus, source, label });
  return row!;
}
