import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { getContact } from "../lib/support.js";
import { giftFxForApp } from "../lib/gift-fx.js";
import { Router } from "express";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { events, houses, lives, notifications, users } from "../db/schema.js";
import { ago, dayGroup } from "../lib/format.js";
import { hiddenSet, hideSet, peopleByIds } from "../lib/views.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { mediaUrl } from "../storage.js";
import { unreadMessages } from "./conversations.js";
import { eventViews, myTickets } from "./events.js";
import { houseViews, listable, unreadHouseMessages } from "./houses.js";
import { liveViews } from "./lives.js";

export function notificationRoutes() {
  const router = Router();
  router.use(requireAuth);

  router.get("/", async (req, res) => {
    const me = currentUserId(req);
    const rows = await db.select().from(notifications).where(eq(notifications.userId, me)).orderBy(desc(notifications.createdAt)).limit(100);
    const [people, hidden] = await Promise.all([peopleByIds(rows.map((r) => r.actorId ?? "")), hideSet(me)]);
    res.json({
      notices: rows.filter((n) => !n.actorId || !hidden.has(n.actorId)).map((n) => ({
        id: n.id,
        kind: n.kind,
        person: n.actorId ? (people.get(n.actorId) ?? null) : null,
        text: n.text,
        time: ago(n.createdAt),
        image: mediaUrl(n.image),
        unread: !n.readAt,
        to: n.target ?? null,
        day: dayGroup(n.createdAt),
      })),
    });
  });

  router.post("/read", async (req, res) => {
    await db
      .update(notifications)
      .set({ readAt: sql`now()` })
      .where(and(eq(notifications.userId, currentUserId(req)), isNull(notifications.readAt)));
    res.json({ ok: true });
  });

  return router;
}

/** Counts for the badges on the tabs and header. */
export function badgeRoutes() {
  const router = Router();
  router.get("/", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const [n] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(eq(notifications.userId, me), isNull(notifications.readAt)));
    res.json({ notifications: n?.n ?? 0, messages: await unreadMessages(me), houses: await unreadHouseMessages(me) });
  });
  return router;
}

export function ticketRoutes() {
  const router = Router();
  router.get("/", requireAuth, async (req, res) => {
    res.json({ tickets: await myTickets(currentUserId(req)) });
  });
  return router;
}

export function searchRoutes() {
  const router = Router();
  router.get("/", async (req, res) => {
    const q = String(req.query.q ?? "").trim().slice(0, 60);
    if (!q) return void res.json({ people: [], lives: [], events: [], houses: [] });
    const like = `%${q.replace(/^[@#]/, "").replace(/[%_]/g, "")}%`;
    const [hidden, userRows, liveRows, eventRows, houseRows] = await Promise.all([
      hiddenSet(req.userId),
      db.select({ id: users.id }).from(users).where(and(eq(users.support, false), or(ilike(users.name, like), ilike(users.handle, like), and(users.discoverable, or(ilike(users.job, like), ilike(users.city, like), ilike(users.town, like)))))).limit(20),
      db
        .select()
        .from(lives)
        .where(and(eq(lives.status, "live"), or(ilike(lives.title, like), ilike(lives.category, like), sql`${lives.hostId} in (select id from users where name ilike ${like})`)))
        .limit(20),
      db.select().from(events).where(and(sql`${events.startsAt} > now() - interval '3 hours'`, or(ilike(events.title, like), ilike(events.place, like)))).limit(20),
      db.select().from(houses).where(or(ilike(houses.name, like), ilike(houses.about, like), sql`array_to_string(${houses.tags}, ' ') ilike ${like}`)).limit(20),
    ]);
    const [people, liveList, eventList, houseList] = await Promise.all([
      peopleByIds(userRows.map((u) => u.id)),
      liveViews(liveRows, req.userId),
      eventViews(eventRows, req.userId),
      houseViews(houseRows, req.userId),
    ]);
    res.json({
      people: [...people.values()].filter((p) => !hidden.has(p.id)),
      lives: liveList.filter((l) => !hidden.has(l.host.id)),
      events: eventList,
      houses: houseList.filter(listable),
    });
  });
  return router;
}

/** What the app checks at launch: the oldest version still allowed, and where to update. */
export function appRoutes() {
  const router = Router();
  router.get("/version", (req, res) => {
    const android = req.query.platform === "android";
    res.set("Cache-Control", "no-store").json({
      minVersion: android ? config.MIN_APP_VERSION_ANDROID : config.MIN_APP_VERSION_IOS,
      storeUrl: android ? config.ANDROID_STORE_URL : config.IOS_STORE_URL,
      message: config.UPDATE_MESSAGE || null,
    });
  });
  /** Contact email and social links for the bottom of the profile page (admins edit them). */
  router.get("/contact", async (_req, res) => {
    res.set("Cache-Control", "public, max-age=300").json(await getContact());
  });
  /** Video clips for big gifts, by gift id (see lib/gift-fx). Gifts without one use the drawn animation. */
  router.get("/gift-fx", async (_req, res) => {
    res.set("Cache-Control", "public, max-age=300").json({ fx: await giftFxForApp() });
  });
  return router;
}
