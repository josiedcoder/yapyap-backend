import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { events, follows, tickets, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { eventWhen } from "../lib/format.js";
import { notify, pushOnly } from "../lib/notify.js";
import { parseId } from "../lib/params.js";
import { claimUpload } from "../lib/uploads.js";
import { hiddenSet, isSample, peopleByIds, SAMPLE_NO_COINS } from "../lib/views.js";
import { announceWallet, earnStars, spendCoins } from "../lib/wallet.js";
import { logger } from "../logger.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { mediaUrl } from "../storage.js";

type EventRow = typeof events.$inferSelect;

export async function eventViews(rows: EventRow[], viewer?: string) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  // Independent lookups go out together; faces of who's going come after, if not hosts.
  const [going, mine, hosts] = await Promise.all([
    db
      .select({ eventId: tickets.eventId, n: sql<number>`count(*)::int`, faces: sql<string[]>`(array_agg(${tickets.userId} order by ${tickets.createdAt} desc))[1:3]` })
      .from(tickets)
      .where(inArray(tickets.eventId, ids))
      .groupBy(tickets.eventId),
    viewer ? db.select().from(tickets).where(and(eq(tickets.userId, viewer), inArray(tickets.eventId, ids))) : Promise.resolve([]),
    peopleByIds(rows.map((r) => r.hostId)),
  ]);
  const missing = going.flatMap((g) => g.faces).filter((u) => !hosts.has(u));
  const people = missing.length ? new Map([...hosts, ...(await peopleByIds(missing))]) : hosts;
  const weekAhead = Date.now() + 7 * 86400000;
  return rows
    .filter((r) => people.has(r.hostId))
    .map((r) => {
      const g = going.find((x) => x.eventId === r.id);
      const ticket = mine.find((t) => t.eventId === r.id);
      return {
        id: r.id,
        title: r.title,
        about: r.about,
        ...eventWhen(r.startsAt),
        startsAt: r.startsAt.toISOString(),
        online: r.online,
        place: r.place,
        country: r.country,
        region: r.region,
        price: r.price,
        coins: r.coins,
        going: r.baseGoing + (g?.n ?? 0),
        goingFaces: (g?.faces ?? []).map((id) => people.get(id)).filter(Boolean),
        image: mediaUrl(r.cover) ?? people.get(r.hostId)!.photo,
        host: people.get(r.hostId)!,
        thisWeek: r.startsAt.getTime() < weekAhead,
        isGoing: !!ticket,
        ticketCode: ticket?.code ?? null,
        isHost: viewer === r.hostId,
      };
    });
}

async function viewerCountry(id: string | undefined) {
  if (!id) return null;
  const [row] = await db.select({ country: users.country }).from(users).where(eq(users.id, id));
  return row?.country ?? null;
}

async function eventOr404(id: string) {
  const [event] = await db.select().from(events).where(eq(events.id, parseId(id, "event")));
  if (!event) throw notFound("event");
  return event;
}

function ticketCode(title: string) {
  const tag = title.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase().padEnd(3, "Y");
  return `YY-${randomBytes(2).readUInt16BE(0).toString().padStart(4, "0").slice(0, 4)}-${tag}`;
}

export function eventRoutes() {
  const router = Router();

  router.get("/", async (req, res) => {
    const filter = String(req.query.filter ?? "All");
    let where = gte(events.startsAt, sql`now() - interval '3 hours'`);
    if (filter === "Online") where = and(where, eq(events.online, true))!;
    if (filter === "Offline") where = and(where, eq(events.online, false))!;
    if (filter === "Free") where = and(where, sql`${events.coins} is null and ${events.price} is null`)!;
    if (filter === "Paid") where = and(where, sql`(${events.coins} is not null or ${events.price} is not null)`)!;
    if (filter === "This week") where = and(where, sql`${events.startsAt} < now() + interval '7 days'`)!;
    if (typeof req.query.host === "string") where = and(where, eq(events.hostId, parseId(req.query.host, "person")))!;
    // Where the viewer is: what they picked in the app, else their profile's country.
    const country = typeof req.query.country === "string" && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : (await viewerCountry(req.userId));
    const region = typeof req.query.region === "string" ? req.query.region.trim().slice(0, 60) : "";
    // An in-person event is in the region if the host picked it, or (older events) its venue names it.
    // Older events have no state saved: their venue may name the state or one of its cities.
    const words = [region, ...(typeof req.query.places === "string" ? req.query.places.split(",") : [])].map((w) => w.trim().replace(/[%_\\]/g, "")).filter((w) => w.length >= 2).slice(0, 12);
    const venueMatch = words.length ? sql.join(words.map((w) => sql`${events.place} ilike ${"%" + w + "%"}`), sql` or `) : sql`false`;
    const inRegion = region ? sql`(lower(coalesce(${events.region}, '')) = lower(${region}) or (${events.region} is null and (${venueMatch})))` : sql`false`;
    const inCountry = country ? sql`${events.country} = ${country}` : sql`false`;
    // "Near me": online events from your country, in-person ones in your state (or country, with no state).
    if (req.query.near === "1" && country) where = and(where, sql`(case when ${events.online} then ${inCountry} else ${inCountry} and ${region ? inRegion : sql`true`} end)`)!;
    // Online: your country first. In person: your state, then your country. Then soonest.
    const closeness = sql`case when ${events.online} then (case when ${inCountry} then 0 else 2 end) else (case when ${inCountry} and ${inRegion} then 0 when ${inCountry} then 1 else 2 end) end`;
    const rows = await db.select().from(events).where(where).orderBy(closeness, asc(events.startsAt)).limit(60);
    const hidden = await hiddenSet(req.userId);
    const list = (await eventViews(rows, req.userId)).filter((e) => !hidden.has(e.host.id));
    // Featured: the most popular paid online event coming up.
    const featured = [...list].sort((a, b) => Number(!!b.coins) - Number(!!a.coins) || b.going - a.going)[0] ?? null;
    res.json({ featured, events: list });
  });

  router.get("/:id", async (req, res) => {
    const [view] = await eventViews([await eventOr404(req.params.id)], req.userId);
    if (!view) throw notFound("event");
    res.json(view);
  });

  router.post("/", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({
        title: z.string().trim().min(3).max(80),
        about: z.string().trim().max(1000).default(""),
        startsAt: z.iso.datetime({ offset: true }),
        online: z.boolean(),
        place: z.string().trim().max(120).default(""),
        country: z.string().regex(/^[A-Za-z]{2}$/).nullish(),
        region: z.string().trim().max(60).nullish(),
        coins: z.number().int().min(1).max(100000).nullish(),
        price: z.string().trim().max(30).nullish(),
        cover: z.string().nullish(),
      })
      .parse(req.body);
    if (new Date(body.startsAt).getTime() < Date.now() - 60000) throw new HttpError(400, "past", "Pick a time in the future");
    // People meet in person at these, so only verified people can host them.
    if (!body.online) {
      const [host] = await db.select({ verified: users.verified }).from(users).where(eq(users.id, me));
      if (!host?.verified) throw new HttpError(403, "verification_required", "Get verified to host an event in person. Send a short face video and your ID from Get verified.");
    }
    const cover = await claimUpload(me, body.cover, ["event"]);
    const [event] = await db
      .insert(events)
      .values({
        hostId: me,
        title: body.title,
        about: body.about,
        startsAt: new Date(body.startsAt),
        online: body.online,
        place: body.place || (body.online ? "Online" : ""),
        country: body.country?.toUpperCase() ?? (await viewerCountry(me)),
        region: body.online ? null : body.region || null,
        coins: body.online ? (body.coins ?? null) : null,
        price: body.online ? null : body.price || null,
        cover,
      })
      .returning();
    const [view] = await eventViews([event!], me);
    // Followers hear about it.
    const fans = await db.select({ id: follows.followerId }).from(follows).where(eq(follows.followeeId, me));
    const [host] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
    const when = eventWhen(event!.startsAt).when;
    await notify(
      fans.map((f) => ({ userId: f.id, actorId: me, kind: "event" as const, text: `is hosting ${event!.title} · ${when}`, target: { event: event!.id }, image: mediaUrl(cover) })),
      { title: `📅 ${host?.name ?? "Someone you follow"} is hosting an event`, body: `${event!.title} · ${when}` },
    );
    res.status(201).json(view);
  });

  /** Gets a ticket. Online events in coins pay the host in Stars; offline prices are paid at the door. */
  router.post("/:id/rsvp", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const event = await eventOr404(req.params.id);
    if (event.hostId === me) throw new HttpError(400, "host", "It's your event");
    if (event.coins && (await isSample(event.hostId))) throw new HttpError(403, "sample", SAMPLE_NO_COINS);
    const [existing] = await db.select().from(tickets).where(and(eq(tickets.eventId, event.id), eq(tickets.userId, me)));
    if (existing) return void res.json({ code: existing.code });
    const code = ticketCode(event.title);
    let coinsLeft: number | null = null;
    await db.transaction(async (tx) => {
      if (event.coins) {
        coinsLeft = await spendCoins(tx, me, event.coins, "ticket", `Ticket · ${event.title}`);
        await earnStars(tx, event.hostId, event.coins, "ticket", `Ticket sold · ${event.title}`);
      }
      await tx.insert(tickets).values({ eventId: event.id, userId: me, code });
    });
    if (coinsLeft !== null) announceWallet(me, { coins: coinsLeft });
    const [guest] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
    await notify(
      { userId: event.hostId, actorId: me, kind: "event", text: `is going to ${event.title}`, target: { event: event.id } },
      {
        title: event.coins ? "🎟️ You sold a ticket" : "🎟️ New RSVP",
        body: `${guest?.name ?? "Someone"} is going to ${event.title}${event.coins ? ` · +${event.coins.toLocaleString("en")} Gold` : ""}`,
      },
    );
    res.status(201).json({ code });
  });

  router.delete("/:id/rsvp", requireAuth, async (req, res) => {
    const event = await eventOr404(req.params.id);
    if (event.coins) throw new HttpError(400, "paid", "Paid tickets can't be cancelled");
    await db.delete(tickets).where(and(eq(tickets.eventId, event.id), eq(tickets.userId, currentUserId(req))));
    res.json({ ok: true });
  });

  return router;
}

export async function myTickets(userId: string) {
  const rows = await db.select().from(tickets).where(eq(tickets.userId, userId)).orderBy(desc(tickets.createdAt));
  if (!rows.length) return [];
  const evs = await db.select().from(events).where(inArray(events.id, rows.map((r) => r.eventId)));
  const views = await eventViews(evs, userId);
  return rows
    .map((r) => {
      const event = views.find((v) => v.id === r.eventId);
      if (!event) return null;
      return { event, code: r.code, status: new Date(event.startsAt).getTime() < Date.now() - 6 * 3600000 ? "Past" : "Confirmed" };
    })
    .filter(Boolean);
}

/** An hour before an event, its ticket holders and host get a reminder. Runs every minute. */
export function startEventReminders() {
  const timer = setInterval(() => {
    void (async () => {
      // Claim the events first, so two servers never remind twice.
      const due = await db
        .update(events)
        .set({ remindedAt: sql`now()` })
        .where(and(isNull(events.remindedAt), lte(events.startsAt, sql`now() + interval '60 minutes'`), gte(events.startsAt, sql`now() - interval '5 minutes'`)))
        .returning();
      for (const event of due) {
        const minutes = Math.max(1, Math.round((event.startsAt.getTime() - Date.now()) / 60_000));
        const soon = minutes >= 55 ? "in an hour" : `in ${minutes} min`;
        const going = await db.select({ id: tickets.userId }).from(tickets).where(eq(tickets.eventId, event.id));
        await notify(
          going.map((t) => ({ userId: t.id, actorId: event.hostId, kind: "event" as const, text: `${event.title} starts ${soon}`, target: { event: event.id }, image: mediaUrl(event.cover) })),
          { title: `⏰ ${event.title} starts ${soon}`, body: event.online ? "Your ticket is ready. Tap to join when it starts." : `See you at ${event.place}. Your ticket is in the app.` },
        );
        await pushOnly(event.hostId, {
          title: `⏰ Your event starts ${soon}`,
          body: `${event.title} · ${going.length} ${going.length === 1 ? "person is" : "people are"} going`,
          category: "events",
          target: { event: event.id },
        });
      }
    })().catch((err) => logger.error({ err }, "event reminders failed"));
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
