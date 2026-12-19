import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { appSettings, conversations, messages, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { pairOf } from "./admin.js";
import { pushOnly } from "./notify.js";
import { dmView } from "../routes/conversations.js";

// Support chats: people write to the YapLive Support account from their profile ("Chat with
// us"), picking what it's about. They're ordinary chats on their side, so they get the inbox,
// pushes and unread counts for free. Admins read and answer them from the admin area, as the
// Support account. Admins also set the contact email and social links shown on profiles.

export const SUPPORT_TOPICS = ["complaint", "suggestion", "question", "problem", "payments", "safety"] as const;
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];

const TOPIC_NAMES: Record<SupportTopic, string> = {
  complaint: "a complaint",
  suggestion: "a suggestion",
  question: "a question",
  problem: "a problem with the app",
  payments: "payments or coins",
  safety: "a safety concern",
};

let supportId: string | null = null;

/** The Support account's id, made on first use (handle "yaplive.support", hidden from Discover). */
export async function supportUserId() {
  if (supportId) return supportId;
  const [found] = await db.select({ id: users.id }).from(users).where(eq(users.support, true)).limit(1);
  if (found) return (supportId = found.id);
  const [made] = await db
    .insert(users)
    .values({ handle: "yaplive.support", name: "YapLive Support", support: true, verified: true, discoverable: false, profileDone: true, bio: "We read every message." })
    .onConflictDoNothing()
    .returning({ id: users.id });
  if (made) return (supportId = made.id);
  // The handle was taken by an earlier run: mark that account.
  const [byHandle] = await db.update(users).set({ support: true }).where(eq(users.handle, "yaplive.support")).returning({ id: users.id });
  return (supportId = byHandle!.id);
}

export async function isSupportUser(userId: string) {
  return userId === (await supportUserId());
}

export const contactSchema = z.object({
  email: z.string().trim().max(120).default(""),
  instagram: z.string().trim().max(200).default(""),
  tiktok: z.string().trim().max(200).default(""),
  x: z.string().trim().max(200).default(""),
  facebook: z.string().trim().max(200).default(""),
  youtube: z.string().trim().max(200).default(""),
  whatsapp: z.string().trim().max(200).default(""),
  website: z.string().trim().max(200).default(""),
});
export type Contact = z.infer<typeof contactSchema>;

const DEFAULT_CONTACT: Contact = { email: "support@yapliveapp.com", instagram: "", tiktok: "", x: "", facebook: "", youtube: "", whatsapp: "", website: "https://yapliveapp.com" };

export async function getContact(): Promise<Contact> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, "contact"));
  return { ...DEFAULT_CONTACT, ...(row ? contactSchema.parse(row.value) : {}) };
}

export async function setContact(value: Contact) {
  await db
    .insert(appSettings)
    .values({ key: "contact", value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: sql`now()` } });
  return getContact();
}

const HELLO: Record<SupportTopic, string> = {
  complaint: "Sorry something went wrong. Tell us what happened and who was involved (their name or @handle helps), with screenshots if you have them.",
  suggestion: "We love ideas. Tell us what you'd like to see in YapLive, or what would make it better for you.",
  question: "Ask away. Tell us what you're trying to do and we'll walk you through it.",
  problem: "Sorry about that. Tell us what isn't working, what you tapped before it happened, and send a screenshot if you can.",
  payments: "Tell us what happened with your payment, coins, Gold or cash out. The date, amount and a screenshot of the receipt help us find it fast.",
  safety: "Thank you for telling us. Share what happened and who was involved. If anyone is in immediate danger, please contact your local emergency services first.",
};

/**
 * Opens someone's support chat about a topic, with a hello from Support that fits it. It shows
 * up in the admins' inbox once they write something (onSupportMessage opens it).
 */
export async function startSupportChat(userId: string, topic: SupportTopic) {
  const sid = await supportUserId();
  const pair = pairOf(userId, sid);
  await db
    .insert(conversations)
    .values({ ...pair, startedBy: userId, accepted: true, unlockedAt: new Date(), unlockedVia: "reply", topic })
    .onConflictDoNothing();
  const [c] = await db.select().from(conversations).where(and(eq(conversations.aId, pair.aId), eq(conversations.bId, pair.bId)));
  const fresh = c!.topic !== topic || c!.supportStatus === "resolved" || !(await hasMessages(c!.id));
  if (!fresh) return c!.id;
  await db.update(conversations).set({ topic, accepted: true }).where(eq(conversations.id, c!.id));
  const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  const first = me?.name.split(" ")[0] || "there";
  await sendAsSupport(c!.id, userId, `Hi ${first}, thanks for getting in touch about ${TOPIC_NAMES[topic]}. ${HELLO[topic]} We'll reply right here.`, false);
  return c!.id;
}

async function hasMessages(conversationId: string) {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages).where(eq(messages.conversationId, conversationId));
  return (row?.n ?? 0) > 0;
}

/** A message from Support into someone's chat: it lands in their inbox like any other, with a push. */
export async function sendAsSupport(conversationId: string, userId: string, text: string, push = true) {
  const sid = await supportUserId();
  const [m] = await db.insert(messages).values({ conversationId, senderId: sid, text }).returning();
  const [c] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  await db
    .update(conversations)
    .set({ lastAt: sql`now()`, ...(c!.aId === sid ? { aReadAt: sql`now()` } : { bReadAt: sql`now()` }) })
    .where(eq(conversations.id, conversationId));
  publish(rooms.user(userId), "message", { conversationId, message: dmView(m!, userId) });
  if (push) {
    await pushOnly(userId, { title: "YapLive Support", body: text.slice(0, 180), category: "messages", target: { chat: conversationId }, group: `chat-${conversationId}` }).catch(() => {});
  }
  return m!;
}

/** Someone wrote to Support: reopen the chat and tell the admins. */
export async function onSupportMessage(conversationId: string, fromId: string, text: string | null) {
  await db.update(conversations).set({ supportStatus: "open" }).where(eq(conversations.id, conversationId));
  if (!config.ADMIN_EMAILS.length) return;
  const admins = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(sql`lower(${users.email})`, config.ADMIN_EMAILS.map((e) => e.toLowerCase())));
  const [[from], [c]] = await Promise.all([
    db.select({ name: users.name }).from(users).where(eq(users.id, fromId)),
    db.select({ topic: conversations.topic }).from(conversations).where(eq(conversations.id, conversationId)),
  ]);
  const topic = (c?.topic as SupportTopic | null) ?? "question";
  for (const a of admins) {
    await pushOnly(a.id, {
      title: `🛟 ${from?.name ?? "Someone"} · ${TOPIC_NAMES[topic]}`,
      body: (text ?? "📷 Sent a photo").slice(0, 180),
      category: "messages",
      target: { page: "support" },
      group: `support-${conversationId}`,
    }).catch((err) => logger.warn({ err }, "couldn't tell an admin about a support message"));
  }
}
