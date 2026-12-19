import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { conversations, messages } from "../db/schema.js";
import { notFound } from "../lib/errors.js";
import { parseId } from "../lib/params.js";
import { contactSchema, getContact, sendAsSupport, setContact, startSupportChat, SUPPORT_TOPICS, supportUserId } from "../lib/support.js";
import { peopleByIds } from "../lib/views.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { publish, rooms } from "../realtime/publish.js";
import { dmView } from "./conversations.js";

/** "Chat with us": opens the person's support chat about a topic. */
export function supportRoutes() {
  const router = Router();
  router.use(requireAuth);
  router.post("/start", async (req, res) => {
    const { topic } = z.object({ topic: z.enum(SUPPORT_TOPICS) }).parse(req.body);
    res.json({ id: await startSupportChat(currentUserId(req), topic) });
  });
  return router;
}

/** Admin side of support chats (mounted inside the admin router, so admins only). */
export function adminSupportRoutes() {
  const router = Router();

  const userOf = (c: typeof conversations.$inferSelect, sid: string) => (c.aId === sid ? c.bId : c.aId);
  const supportReadAt = (c: typeof conversations.$inferSelect, sid: string) => (c.aId === sid ? c.aReadAt : c.bReadAt);

  async function threadOr404(id: string) {
    const sid = await supportUserId();
    const [c] = await db.select().from(conversations).where(eq(conversations.id, parseId(id, "chat")));
    if (!c || (c.aId !== sid && c.bId !== sid)) throw notFound("chat");
    return { c, sid };
  }

  /** Support chats, newest activity first. Open ones by default. */
  router.get("/", async (req, res) => {
    const status = z.enum(["open", "resolved", "all"]).default("open").parse(req.query.status);
    const sid = await supportUserId();
    const mine = or(eq(conversations.aId, sid), eq(conversations.bId, sid));
    const rows = await db
      .select()
      .from(conversations)
      .where(and(mine, status === "all" ? isNotNull(conversations.supportStatus) : eq(conversations.supportStatus, status)))
      .orderBy(desc(conversations.lastAt))
      .limit(100);
    const ids = rows.map((c) => c.id);
    const [people, lasts, unread] = await Promise.all([
      peopleByIds(rows.map((c) => userOf(c, sid))),
      ids.length
        ? db
            .selectDistinctOn([messages.conversationId], { conversationId: messages.conversationId, text: messages.text, image: messages.image, senderId: messages.senderId })
            .from(messages)
            .where(inArray(messages.conversationId, ids))
            .orderBy(messages.conversationId, desc(messages.createdAt))
        : [],
      ids.length
        ? db
            .select({ conversationId: messages.conversationId, n: sql<number>`count(*)::int` })
            .from(messages)
            .innerJoin(conversations, eq(conversations.id, messages.conversationId))
            .where(
              and(
                inArray(messages.conversationId, ids),
                sql`${messages.senderId} <> ${sid}`,
                sql`${messages.createdAt} > coalesce(case when ${conversations.aId} = ${sid} then ${conversations.aReadAt} else ${conversations.bReadAt} end, 'epoch')`,
              ),
            )
            .groupBy(messages.conversationId)
        : [],
    ]);
    const lastBy = new Map(lasts.map((l) => [l.conversationId, l]));
    const unreadBy = new Map(unread.map((u) => [u.conversationId, u.n]));
    res.json({
      chats: rows
        .filter((c) => people.has(userOf(c, sid)))
        .map((c) => {
          const last = lastBy.get(c.id);
          return {
            id: c.id,
            person: people.get(userOf(c, sid))!,
            topic: c.topic,
            status: c.supportStatus ?? "open",
            last: last ? { text: last.text ?? (last.image ? "📷 Photo" : ""), fromSupport: last.senderId === sid } : null,
            unread: unreadBy.get(c.id) ?? 0,
            at: c.lastAt.toISOString(),
          };
        }),
    });
  });

  router.get("/:id", async (req, res) => {
    const { c, sid } = await threadOr404(req.params.id);
    const rows = (await db.select().from(messages).where(eq(messages.conversationId, c.id)).orderBy(desc(messages.createdAt)).limit(300)).reverse();
    const userId = userOf(c, sid);
    const person = (await peopleByIds([userId])).get(userId);
    if (!person) throw notFound("chat");
    if (rows.some((m) => m.senderId !== sid && (!supportReadAt(c, sid) || m.createdAt > supportReadAt(c, sid)!))) {
      await db.update(conversations).set(c.aId === sid ? { aReadAt: sql`now()` } : { bReadAt: sql`now()` }).where(eq(conversations.id, c.id));
      publish(rooms.user(userId), "conversation:read", { conversationId: c.id });
    }
    res.json({
      id: c.id,
      person,
      topic: c.topic,
      status: c.supportStatus ?? "open",
      startedAt: c.createdAt.toISOString(),
      messages: rows.map((m, i) => dmView(m, sid, rows[i - 1])),
    });
  });

  /** Reply as YapLive Support. It shows in their inbox and pushes to their phone. */
  router.post("/:id/messages", async (req, res) => {
    const { c, sid } = await threadOr404(req.params.id);
    const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
    const m = await sendAsSupport(c.id, userOf(c, sid), text);
    res.status(201).json(dmView(m, sid));
  });

  router.post("/:id/status", async (req, res) => {
    const { c } = await threadOr404(req.params.id);
    const { status } = z.object({ status: z.enum(["open", "resolved"]) }).parse(req.body);
    await db.update(conversations).set({ supportStatus: status }).where(eq(conversations.id, c.id));
    res.json({ status });
  });

  return router;
}

/** Admins edit the contact email and social links shown on profiles. */
export function adminContactRoutes() {
  const router = Router();
  router.get("/", async (_req, res) => void res.json(await getContact()));
  router.put("/", async (req, res) => void res.json(await setContact(contactSchema.parse(req.body))));
  return router;
}
