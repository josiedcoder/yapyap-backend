import { and, eq, gte, ne, sql } from "drizzle-orm";
import { isSample } from "./views.js";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { conversations, messages, users } from "../db/schema.js";

// Who pays to start a chat. Everyone gets FREE_CHATS_PER_MONTH new chats a month (from the
// 1st, Lagos time); after that a chat costs CHAT_UNLOCK_COINS coins, or Premium makes them
// unlimited. Only the person who starts a chat pays: replying is always free, and once a chat
// is open both people write freely. Gifts can be sent in any chat.

type ConvRow = typeof conversations.$inferSelect;

/** The start of this month in Lagos, as a timestamp. */
export const monthStart = sql`(date_trunc('month', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos')`;

export async function isPremium(userId: string) {
  const [u] = await db.select({ until: users.premiumUntil }).from(users).where(eq(users.id, userId));
  return !!u?.until && u.until > new Date();
}

export async function freeChatsUsed(userId: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(conversations)
    .where(and(eq(conversations.startedBy, userId), eq(conversations.unlockedVia, "free"), gte(conversations.unlockedAt, monthStart)));
  return row?.n ?? 0;
}

async function otherHasWritten(c: ConvRow, me: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.conversationId, c.id), ne(messages.senderId, me)));
  return (row?.n ?? 0) > 0;
}

/** Does `me` still have to unlock this chat before writing in it? */
export async function needsUnlock(c: ConvRow, me: string) {
  if (c.unlockedAt || c.startedBy !== me) return false;
  // Chats with sample people are free and don't use up a free chat.
  if (await isSample(c.aId === me ? c.bId : c.aId)) return false;
  if (await otherHasWritten(c, me)) {
    await unlock(c.id, "reply");
    return false;
  }
  return true;
}

/** Marks it open; false if someone else got there first (so nothing is charged twice). */
export async function unlock(conversationId: string, via: "free" | "coins" | "premium" | "reply", tx: Pick<typeof db, "update"> = db) {
  const rows = await tx
    .update(conversations)
    .set({ unlockedAt: sql`now()`, unlockedVia: via })
    .where(and(eq(conversations.id, conversationId), sql`${conversations.unlockedAt} is null`))
    .returning({ id: conversations.id });
  return rows.length > 0;
}

/** What the chat screen shows: open, or how this person can open it. */
export async function chatAccess(c: ConvRow, me: string) {
  const [locked, premium, used] = await Promise.all([needsUnlock(c, me), isPremium(me), freeChatsUsed(me)]);
  return {
    locked,
    premium,
    freePerMonth: config.FREE_CHATS_PER_MONTH,
    freeLeft: Math.max(0, config.FREE_CHATS_PER_MONTH - used),
    price: config.CHAT_UNLOCK_COINS,
    premiumPrice: config.PREMIUM_PRICE_LABEL,
  };
}
