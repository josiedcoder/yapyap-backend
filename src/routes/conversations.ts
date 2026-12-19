import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { blocks, conversations, follows, messages, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { ago, clockTime } from "../lib/format.js";
import { giftById, isPremiumGift } from "../lib/gifts.js";
import { requirePremium } from "../lib/premium.js";
import { notify, pushOnly } from "../lib/notify.js";
import { parseId } from "../lib/params.js";
import { claimUpload } from "../lib/uploads.js";
import { hideSet, isSample, peopleByIds, SAMPLE_NO_COINS } from "../lib/views.js";
import { hiddenPair } from "../lib/admin.js";
import { chatAccess, isPremium, freeChatsUsed, needsUnlock, unlock } from "../lib/chats.js";
import { config } from "../config.js";
import { announceWallet, earnFromGift, spendCoins, spendForGift } from "../lib/wallet.js";
import { bumpTask } from "../lib/tasks.js";
import { isSupportUser, onSupportMessage } from "../lib/support.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { publish, rooms } from "../realtime/publish.js";
import { mediaUrl } from "../storage.js";
import { findUser } from "./users.js";

// Direct messages. Someone who follows you can message you straight away; anyone else
// lands in your requests. Starting a chat uses one of the month's free chats, coins or
// Premium (lib/chats.ts); replying is always free. Gifts can be sent in any chat.

type ConvRow = typeof conversations.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

const other = (c: ConvRow, me: string) => (c.aId === me ? c.bId : c.aId);
const myReadAt = (c: ConvRow, me: string) => (c.aId === me ? c.aReadAt : c.bReadAt);

async function follows_(followerId: string, followeeId: string) {
  const [row] = await db
    .select()
    .from(follows)
    .where(and(eq(follows.followerId, followerId), eq(follows.followeeId, followeeId)));
  return !!row;
}

async function isBlocked(a: string, b: string) {
  const [row] = await db
    .select()
    .from(blocks)
    .where(or(and(eq(blocks.blockerId, a), eq(blocks.blockedId, b)), and(eq(blocks.blockerId, b), eq(blocks.blockedId, a))));
  return !!row;
}

export function dmView(m: MessageRow, me: string, previous?: MessageRow) {
  const gift = m.giftId ? giftById(m.giftId) : null;
  const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
  const label = (d: Date) => {
    const a = ago(d);
    return /m$|h$|now/.test(a) ? "Today" : a;
  };
  return {
    id: m.id,
    mine: m.senderId === me,
    text: m.text,
    image: mediaUrl(m.image),
    gift: gift ? { id: gift.id, name: gift.name, coins: m.giftCoins ?? gift.coins } : null,
    time: clockTime(m.createdAt),
    at: m.createdAt.toISOString(),
    day: !previous || day(previous.createdAt) !== day(m.createdAt) ? label(m.createdAt) : undefined,
  };
}

async function convOr404(id: string, me: string) {
  const [c] = await db.select().from(conversations).where(eq(conversations.id, parseId(id, "chat")));
  if (!c || (c.aId !== me && c.bId !== me)) throw notFound("chat");
  if (await hiddenPair(c.aId, c.bId)) throw notFound("chat");
  return c;
}

async function listFor(me: string, kind: "inbox" | "requests") {
  const where =
    kind === "inbox"
      ? and(or(eq(conversations.aId, me), eq(conversations.bId, me)), or(eq(conversations.accepted, true), eq(conversations.startedBy, me)))
      : and(or(eq(conversations.aId, me), eq(conversations.bId, me)), eq(conversations.accepted, false), sql`${conversations.startedBy} <> ${me}`);
  const rows = await db.select().from(conversations).where(where).orderBy(desc(conversations.lastAt)).limit(100);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  // The rest goes out together: each lookup is a trip to the database.
  const [lasts, unread, people, hidden] = await Promise.all([
    db
      .selectDistinctOn([messages.conversationId], { m: messages })
      .from(messages)
      .where(inArray(messages.conversationId, ids))
      .orderBy(messages.conversationId, desc(messages.createdAt)),
    db
      .select({ id: messages.conversationId, n: sql<number>`count(*)::int` })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(
        and(
          inArray(messages.conversationId, ids),
          sql`${messages.senderId} <> ${me}`,
          sql`${messages.createdAt} > coalesce(case when ${conversations.aId} = ${me} then ${conversations.aReadAt} else ${conversations.bReadAt} end, 'epoch')`,
        ),
      )
      .groupBy(messages.conversationId),
    peopleByIds(rows.map((r) => other(r, me))),
    hideSet(me),
  ]);
  const list = rows
    .map((c) => {
      const last = lasts.find((l) => l.m.conversationId === c.id)?.m;
      if (!last) return null;
      const person = people.get(other(c, me));
      if (!person || hidden.has(person.id)) return null;
      const gift = last.giftId ? giftById(last.giftId) : null;
      const text = last.text ?? (gift ? `Sent a ${gift.name}` : last.image ? "Sent a photo" : "");
      return {
        id: c.id,
        person,
        last: last.senderId === me ? `You: ${text}` : text,
        time: ago(last.createdAt),
        unread: unread.find((u) => u.id === c.id)?.n ?? 0,
        online: person.online,
        accepted: c.accepted,
      };
    })
    .filter((c) => c !== null);
  // Requests from Premium members come first, newest first within each.
  return kind === "requests" ? [...list].sort((x, y) => Number(y.person.premium) - Number(x.person.premium)) : list;
}

export function conversationRoutes() {
  const router = Router();
  router.use(requireAuth);

  router.get("/", async (req, res) => {
    const me = currentUserId(req);
    const [inbox, requests] = await Promise.all([listFor(me, "inbox"), listFor(me, "requests")]);
    res.json({ conversations: inbox, requests: requests.length });
  });

  router.get("/requests", async (req, res) => {
    res.json({ requests: await listFor(currentUserId(req), "requests") });
  });

  /** Opens (or finds) the chat with someone. */
  router.post("/", async (req, res) => {
    const me = currentUserId(req);
    const { to } = z.object({ to: z.string() }).parse(req.body);
    const them = await findUser(to);
    if (them.id === me) throw new HttpError(400, "self", "You can't message yourself");
    if (await hiddenPair(me, them.id)) throw notFound("person");
    if (await isBlocked(me, them.id)) throw new HttpError(403, "blocked", "You can't message this person");
    const [aId, bId] = me < them.id ? [me, them.id] : [them.id, me];
    const accepted = await follows_(them.id, me);
    await db.insert(conversations).values({ aId, bId, startedBy: me, accepted }).onConflictDoNothing();
    const [c] = await db.select().from(conversations).where(and(eq(conversations.aId, aId), eq(conversations.bId, bId)));
    if (!c!.accepted && accepted) await db.update(conversations).set({ accepted: true }).where(eq(conversations.id, c!.id));
    res.json({ id: c!.id });
  });

  router.get("/:id", async (req, res) => {
    const me = currentUserId(req);
    const c = await convOr404(req.params.id, me);
    const rows = (
      await db.select().from(messages).where(eq(messages.conversationId, c.id)).orderBy(desc(messages.createdAt)).limit(200)
    ).reverse();
    const person = (await peopleByIds([other(c, me)])).get(other(c, me));
    if (!person) throw notFound("chat");
    await markRead(c, me);
    res.json({
      id: c.id,
      person,
      accepted: c.accepted,
      isRequest: !c.accepted && c.startedBy !== me,
      // Older app versions read this; chats no longer need a gift.
      giftToMessage: null,
      access: await chatAccess(c, me),
      blocked: await isBlocked(me, person.id),
      messages: rows.map((m, i) => dmView(m, me, rows[i - 1])),
    });
  });

  router.post("/:id/messages", async (req, res) => {
    const me = currentUserId(req);
    const c = await convOr404(req.params.id, me);
    const otherId = other(c, me);
    if (await isBlocked(me, otherId)) throw new HttpError(403, "blocked", "You can't message this person");
    const body = z
      .object({ text: z.string().trim().max(2000).nullish(), image: z.string().nullish(), giftId: z.string().nullish() })
      .refine((b) => b.text || b.image || b.giftId, "Say something")
      .parse(req.body);
    const gift = body.giftId ? giftById(body.giftId) : null;
    if (body.giftId && !gift) throw new HttpError(400, "bad_gift", "That gift doesn't exist");
    if (gift && isPremiumGift(gift)) await requirePremium(me);
    // Whoever writes first is the one starting the chat (opening the screen doesn't count).
    if (c.startedBy !== me && !c.unlockedAt) {
      const [any] = await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, c.id)).limit(1);
      if (!any) {
        await db.update(conversations).set({ startedBy: me }).where(eq(conversations.id, c.id));
        c.startedBy = me;
      }
    }
    if (gift && (await isSample(otherId))) throw new HttpError(403, "sample", SAMPLE_NO_COINS);
    // Starting a chat: Premium, else one of this month's free chats, else it has to be
    // unlocked with coins first (POST /:id/unlock). Gifts go through either way.
    if (!gift && (await needsUnlock(c, me))) {
      if (await isPremium(me)) await unlock(c.id, "premium");
      else if ((await freeChatsUsed(me)) < config.FREE_CHATS_PER_MONTH) await unlock(c.id, "free");
      else throw new HttpError(402, "chat_limit", `You've used your free chats this month. Unlock this chat for ${config.CHAT_UNLOCK_COINS} coins or get Premium.`);
    }
    // A request can't run on: one message until they accept (gifts are fine).
    if (!c.accepted && c.startedBy === me && !gift) {
      const [sent] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(messages)
        .where(and(eq(messages.conversationId, c.id), eq(messages.senderId, me), sql`${messages.giftId} is null`));
      if ((sent?.n ?? 0) >= 3) throw new HttpError(429, "wait_accept", "Wait for them to accept your request");
    }
    const image = await claimUpload(me, body.image, ["chat"]);
    const [sender] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
    const result = await db.transaction(async (tx) => {
      let paid: Awaited<ReturnType<typeof spendForGift>> | null = null;
      let stars: number | null = null;
      if (gift) {
        const [them] = await tx.select({ name: users.name }).from(users).where(eq(users.id, otherId));
        paid = await spendForGift(tx, me, gift.coins, "gift", `${gift.name} to ${them?.name ?? "someone"} (message)`);
        stars = (await earnFromGift(tx, otherId, paid, "dm_gift", `${gift.name} from ${sender?.name ?? "someone"} (message)`))?.stars ?? null;
      }
      const [m] = await tx
        .insert(messages)
        .values({ conversationId: c.id, senderId: me, text: body.text || null, image, giftId: gift?.id ?? null, giftCoins: gift?.coins ?? null })
        .returning();
      await tx
        .update(conversations)
        .set({ lastAt: sql`now()`, ...(c.aId === me ? { aReadAt: sql`now()` } : { bReadAt: sql`now()` }) })
        .where(eq(conversations.id, c.id));
      return { m: m!, paid, stars };
    });
    if (result.paid) {
      announceWallet(me, { coins: result.paid.coins, bonusCoins: result.paid.bonusCoins });
      bumpTask([me], "gift");
    }
    if (result.stars !== null) announceWallet(otherId, { stars: result.stars });
    publish(rooms.user(otherId), "message", { conversationId: c.id, message: dmView(result.m, otherId) });
    if (await isSupportUser(otherId)) {
      await onSupportMessage(c.id, me, body.text || null);
      return void res.status(201).json(dmView(result.m, me));
    }
    const who = sender?.name ?? "Someone";
    if (gift) {
      await notify(
        { userId: otherId, actorId: me, kind: "gift", text: `sent you a ${gift.name} in messages`, target: { chat: c.id } },
        {
          title: `🎁 ${who} sent you a ${gift.name}`,
          body: `${result.paid?.fromCoins ? `+${result.paid.fromCoins.toLocaleString("en")} Gold` : "A gift"}${body.text ? ` · “${body.text.slice(0, 80)}”` : ""}`,
          category: "gifts",
          group: `chat-${c.id}`,
        },
      );
    } else {
      const request = !c.accepted && c.startedBy === me;
      await pushOnly(otherId, {
        title: request ? `💬 ${who} wants to chat` : who,
        body: body.text ? body.text.slice(0, 180) : "📷 Sent a photo",
        from: me,
        category: "messages",
        target: { chat: c.id },
        group: `chat-${c.id}`,
      });
    }
    res.status(201).json(dmView(result.m, me));
  });

  /** Pays CHAT_UNLOCK_COINS to start this chat after the month's free ones. The coins go to YapLive. */
  router.post("/:id/unlock", async (req, res) => {
    const me = currentUserId(req);
    const c = await convOr404(req.params.id, me);
    if (!(await needsUnlock(c, me))) return void res.json({ ok: true, coins: null });
    const [them] = await db.select({ name: users.name }).from(users).where(eq(users.id, other(c, me)));
    const coins = await db.transaction(async (tx) => {
      // Only charge if this call is the one that opens it.
      if (!(await unlock(c.id, "coins", tx))) return null;
      return spendCoins(tx, me, config.CHAT_UNLOCK_COINS, "chat", `Chat with ${them?.name ?? "someone"}`);
    });
    if (coins !== null) announceWallet(me, { coins });
    res.json({ ok: true, coins });
  });

  router.post("/:id/accept", async (req, res) => {
    const me = currentUserId(req);
    const c = await convOr404(req.params.id, me);
    await db.update(conversations).set({ accepted: true }).where(eq(conversations.id, c.id));
    res.json({ ok: true });
  });

  router.delete("/:id", async (req, res) => {
    const me = currentUserId(req);
    const c = await convOr404(req.params.id, me);
    await db.delete(conversations).where(eq(conversations.id, c.id));
    res.status(204).end();
  });

  router.post("/:id/read", async (req, res) => {
    const me = currentUserId(req);
    await markRead(await convOr404(req.params.id, me), me);
    res.json({ ok: true });
  });

  return router;
}

async function markRead(c: ConvRow, me: string) {
  await db
    .update(conversations)
    .set(c.aId === me ? { aReadAt: sql`now()` } : { bReadAt: sql`now()` })
    .where(eq(conversations.id, c.id));
  publish(rooms.user(other(c, me)), "conversation:read", { conversationId: c.id });
}

export async function unreadMessages(me: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        or(eq(conversations.aId, me), eq(conversations.bId, me)),
        or(eq(conversations.accepted, true), eq(conversations.startedBy, me)),
        sql`${messages.senderId} <> ${me}`,
        gt(messages.createdAt, sql`coalesce(case when ${conversations.aId} = ${me} then ${conversations.aReadAt} else ${conversations.bReadAt} end, 'epoch')`),
      ),
    );
  return row?.n ?? 0;
}

export { myReadAt };
