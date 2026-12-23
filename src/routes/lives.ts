import { randomBytes } from "node:crypto";
import { and, desc, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { follows, gameMatches, giftSends, houseMembers, houses, liveMessages, liveStage, lives, users } from "../db/schema.js";
import { callsService } from "../lib/calls-service.js";
import { HttpError, notFound } from "../lib/errors.js";
import { compact } from "../lib/format.js";
import { announce } from "../lib/matches.js";
import { giftById, GOLD_VALUE_NGN, isPremiumGift } from "../lib/gifts.js";
import { requirePremium } from "../lib/premium.js";
import { mentionNudge } from "../lib/nudges.js";
import { notify, pushOnly } from "../lib/notify.js";
import { parseId } from "../lib/params.js";
import { claimUpload } from "../lib/uploads.js";
import { followingSet, hiddenSet, isSample, peopleByIds, SAMPLE_NO_COINS, type Person } from "../lib/views.js";
import { endPkFor, livesInPk, scorePkGift } from "./pk.js";
import { announceWallet, earnFromGift, spendForGift } from "../lib/wallet.js";
import { bumpTask } from "../lib/tasks.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { mediaUrl } from "../storage.js";
import { isLeader } from "../lib/leader.js";
import { key, redis } from "../redis.js";
import { memo } from "../lib/memo.js";

// A live is a LiveKit room from the calls service, named by the live's id. The host and
// guests on stage publish camera and mic; viewers (guests too) join hidden and only watch.
// Chat, gifts and the stage go over Socket.IO in the live's room. Seeded lives play a
// sample clip or photo instead (demo) and never end.

type LiveRow = typeof lives.$inferSelect;
const MAX_ON_STAGE = 8;
export const SEAT_CHOICES = [4, 6, 9] as const;

/** Seats on a live's stage, host included. */
const seatsOf = (live: Pick<LiveRow, "seats">) => Math.min(MAX_ON_STAGE + 1, live.seats ?? MAX_ON_STAGE + 1);
/** How many guests fit on a live's stage. */
const guestRoom = (live: Pick<LiveRow, "seats">) => seatsOf(live) - 1;

const goalSchema = z.object({ text: z.string().trim().min(1).max(40), target: z.number().int().min(10).max(10_000_000) });
const ROOM = { metadata: "{}", maxParticipants: 0, emptyTimeoutSeconds: 600, participantEvents: "publishers" as const };

export type LiveView = {
  id: string;
  kind: "solo" | "group";
  host: Person;
  title: string | null;
  category: string;
  image: string | null;
  video: string | null;
  poster: string | null;
  guests: Person[];
  house: { id: string; name: string } | null;
  viewers: string;
  viewerCount: number;
  stars: string;
  starCount: number;
  isNew: boolean;
  following: boolean;
  demo: boolean;
  pk: boolean;
  /** The game being played in this live right now (ludo, pool…), for its logo on the tile. */
  game: string | null;
  /** Everyone who comes in is asked on stage. */
  inviteToStage: boolean;
  /** Group lives: seats on the stage, host included (4, 6 or 9). */
  seats: number;
  /** The host's goal, reached with Stars from gifts in this live. */
  goal: { text: string; target: number } | null;
  likes: number;
  startedAt: string;
  status: "live" | "ended";
};

/** Lives as the app shows them, with hosts, guests on stage and house names. */
export async function liveViews(rows: LiveRow[], viewerId?: string): Promise<LiveView[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const houseIds = rows.map((r) => r.houseId).filter((x): x is string => !!x);
  // Independent lookups go out together: each is a trip to the database.
  const [stage, houseRows, following, inPk, games, hosts] = await Promise.all([
    db
      .select({ liveId: liveStage.liveId, userId: liveStage.userId })
      .from(liveStage)
      .where(and(inArray(liveStage.liveId, ids), eq(liveStage.status, "on")))
      .orderBy(liveStage.createdAt),
    houseIds.length ? db.select({ id: houses.id, slug: houses.slug, name: houses.name }).from(houses).where(inArray(houses.id, houseIds)) : Promise.resolve([]),
    followingSet(viewerId, rows.map((r) => r.hostId)),
    livesInPk(ids),
    gamesIn(ids),
    peopleByIds(rows.map((r) => r.hostId)),
  ]);
  // Guests on stage who aren't hosts here: one more lookup, only when there are any.
  const missing = stage.map((s) => s.userId).filter((u) => !hosts.has(u));
  const people = missing.length ? new Map([...hosts, ...(await peopleByIds(missing))]) : hosts;
  return rows
    .filter((r) => people.has(r.hostId))
    .map((r) => {
      const host = people.get(r.hostId)!;
      const house = houseRows.find((h) => h.id === r.houseId);
      return {
        id: r.id,
        kind: r.kind,
        host,
        title: r.title,
        category: r.category,
        image: mediaUrl(r.cover) ?? (r.demoPoster ? mediaUrl(r.demoPoster) : host.photo),
        video: mediaUrl(r.demoVideo),
        poster: mediaUrl(r.demoPoster),
        guests: stage.filter((s) => s.liveId === r.id && people.has(s.userId)).map((s) => people.get(s.userId)!),
        house: house ? { id: house.slug, name: house.name } : null,
        viewers: compact(r.viewers),
        viewerCount: r.viewers,
        stars: compact(r.stars),
        starCount: r.stars,
        isNew: r.startedAt.getTime() > Date.now() - 45 * 60000,
        following: following.has(r.hostId),
        demo: r.demo,
        /** In a PK battle right now. */
        pk: inPk.has(r.id),
        game: games.get(r.id) ?? null,
        inviteToStage: r.kind === "group" && r.inviteToStage,
        seats: seatsOf(r),
        goal: r.goalText && r.goalTarget ? { text: r.goalText, target: r.goalTarget } : null,
        likes: r.likes,
        startedAt: r.startedAt.toISOString(),
        status: r.status,
      };
    });
}

async function liveOr404(id: string) {
  const [live] = await db.select().from(lives).where(eq(lives.id, parseId(id, "live")));
  if (!live) throw notFound("live");
  return live;
}

/**
 * Puts someone on the host's stage (their camera and mic go live), e.g. when the host says yes
 * to playing them. Refused when the stage is full.
 */
export async function bringOnStage(liveId: string, hostId: string, userId: string) {
  const [seat] = await db.select().from(liveStage).where(and(eq(liveStage.liveId, liveId), eq(liveStage.userId, userId)));
  if (seat?.status !== "on") {
    const [live] = await db.select({ seats: lives.seats }).from(lives).where(eq(lives.id, liveId));
    const onCount = await db.$count(liveStage, and(eq(liveStage.liveId, liveId), eq(liveStage.status, "on")));
    if (onCount >= guestRoom(live ?? { seats: null })) throw new HttpError(409, "stage_full", "Your stage is full. Take someone off it first.");
    await db
      .insert(liveStage)
      .values({ liveId, userId, status: "on" })
      .onConflictDoUpdate({ target: [liveStage.liveId, liveStage.userId], set: { status: "on" } });
  }
  publish(rooms.user(userId), "stage:accepted", { liveId, host: await hostName(hostId) });
  await announceStage(liveId);
}

async function hostName(id: string) {
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, id));
  return u?.name ?? "Host";
}

async function topGifters(liveId: string, limit = 10) {
  const rows = await db
    .select({ id: giftSends.fromId, coins: sql<number>`sum(${giftSends.coins})::int` })
    .from(giftSends)
    .where(eq(giftSends.liveId, liveId))
    .groupBy(giftSends.fromId)
    .orderBy(desc(sql`sum(${giftSends.coins})`))
    .limit(limit);
  const people = await peopleByIds(rows.map((r) => r.id));
  return rows.filter((r) => people.has(r.id)).map((r) => ({ person: people.get(r.id)!, coins: r.coins }));
}

/** Stars each person got from gifts in a live, by id. */
async function pointsIn(liveId: string) {
  const rows = await db
    .select({ id: giftSends.toId, coins: sql<number>`sum(${giftSends.coins})::int` })
    .from(giftSends)
    .where(eq(giftSends.liveId, liveId))
    .groupBy(giftSends.toId);
  return Object.fromEntries(rows.map((r) => [r.id, r.coins]));
}

/** Lives on now, ranked by gifts in the last hour (top 99): live id → place. */
function hourlyRanks() {
  return memo("live-hourly-ranks", 30_000, async () => {
    const rows = await db
      .select({ id: giftSends.liveId, coins: sql<number>`sum(${giftSends.coins})::int` })
      .from(giftSends)
      .innerJoin(lives, eq(lives.id, giftSends.liveId))
      .where(and(eq(lives.status, "live"), gte(giftSends.createdAt, sql`now() - interval '1 hour'`)))
      .groupBy(giftSends.liveId)
      .orderBy(desc(sql`sum(${giftSends.coins})`))
      .limit(99);
    return new Map(rows.map((r, i) => [r.id!, i + 1]));
  });
}

async function stageOf(liveId: string) {
  const rows = await db.select().from(liveStage).where(eq(liveStage.liveId, liveId)).orderBy(liveStage.createdAt);
  const people = await peopleByIds(rows.map((r) => r.userId));
  const pick = (status: string) => rows.filter((r) => r.status === status && people.has(r.userId)).map((r) => people.get(r.userId)!);
  return { on: pick("on"), requests: pick("requested"), invited: pick("invited") };
}

async function announceStage(liveId: string) {
  publish(rooms.live(liveId), "live:stage", { liveId, ...(await stageOf(liveId)) });
}

/** For each live, the game being set up or played in it right now (the newest one). */
async function gamesIn(liveIds: string[]) {
  const rows = await db
    .selectDistinctOn([gameMatches.liveId], { liveId: gameMatches.liveId, game: gameMatches.game })
    .from(gameMatches)
    .where(and(inArray(gameMatches.liveId, liveIds), inArray(gameMatches.status, ["waiting", "playing"])))
    .orderBy(gameMatches.liveId, desc(gameMatches.createdAt));
  return new Map(rows.map((r) => [r.liveId!, r.game as string]));
}

/** The game being played in a live right now (or that just finished, so its result shows). */
async function gameIn(liveId: string) {
  const [m] = await db
    .select({ id: gameMatches.id, game: gameMatches.game, status: gameMatches.status })
    .from(gameMatches)
    .where(and(eq(gameMatches.liveId, liveId), sql`(${gameMatches.status} in ('waiting', 'playing') or (${gameMatches.status} = 'done' and ${gameMatches.endedAt} > now() - interval '2 minutes'))`))
    .orderBy(desc(gameMatches.createdAt))
    .limit(1);
  return m ?? null;
}

/** Ends a live once: tells everyone, then closes the media room. */
export async function endLive(liveId: string) {
  const [ended] = await db
    .update(lives)
    .set({ status: "ended", endedAt: sql`now()`, viewers: 0 })
    .where(and(eq(lives.id, liveId), eq(lives.status, "live")))
    .returning();
  if (!ended) return null;
  await db.delete(liveStage).where(eq(liveStage.liveId, liveId));
  // A game nobody started yet goes with the live; one being played carries on in the app.
  await db
    .update(gameMatches)
    .set({ status: "cancelled", endedAt: new Date(), version: sql`${gameMatches.version} + 1` })
    .where(and(eq(gameMatches.liveId, liveId), eq(gameMatches.status, "waiting")))
    .returning()
    .then((rows) => Promise.all(rows.map((m) => announce(m))))
    .catch((err) => logger.error({ err }, "cancelling the live's game failed"));
  await endPkFor(liveId).catch((err) => logger.error({ err }, "ending the PK failed"));
  publish(rooms.live(liveId), "live:ended", { liveId });
  if (!ended.demo) setTimeout(() => void callsService.closeRoom(liveId).catch(() => {}), 4000).unref();
  return ended;
}

async function summaryOf(live: LiveRow) {
  const end = live.endedAt ?? new Date();
  const [gifts] = await db
    .select({ n: sql<number>`coalesce(sum(${giftSends.count}),0)::int` })
    .from(giftSends)
    .where(eq(giftSends.liveId, live.id));
  return {
    liveId: live.id,
    seconds: Math.round((end.getTime() - live.startedAt.getTime()) / 1000),
    peakViewers: live.peakViewers,
    stars: live.stars,
    starsValue: Math.round(live.stars * GOLD_VALUE_NGN),
    newFollowers: live.newFollowers,
    gifts: gifts?.n ?? 0,
    topGifters: await topGifters(live.id, 3),
  };
}

/** Ends lives whose host's app stopped checking in (closed, crashed, lost signal). */
export function startLiveSweep() {
  const timer = setInterval(() => {
    void (async () => {
      if (!(await isLeader("live-sweep", 30_000))) return;
      const stale = await db
        .select({ id: lives.id })
        .from(lives)
        .where(
          and(
            eq(lives.status, "live"),
            eq(lives.demo, false),
            lt(lives.hostSeenAt, sql`now() - make_interval(secs => ${config.LIVE_HOST_GRACE_SECONDS})`),
          ),
        );
      for (const live of stale) await endLive(live.id);
    })().catch((err) => logger.error({ err }, "live sweep failed"));
  }, 30_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function liveRoutes() {
  const router = Router();

  router.get("/", async (req, res) => {
    const tab = String(req.query.tab ?? "Popular");
    const viewer = req.userId;
    let where = eq(lives.status, "live");
    if (tab === "Group") where = and(where, eq(lives.kind, "group"))!;
    if (tab === "Following") {
      if (!viewer) return void res.json({ lives: [] });
      where = and(where, sql`${lives.hostId} in (select ${follows.followeeId} from ${follows} where ${follows.followerId} = ${viewer})`)!;
    }
    if (tab === "Nearby") {
      const [me] = viewer ? await db.select({ city: users.city }).from(users).where(eq(users.id, viewer)) : [];
      const city = me?.city ?? (typeof req.query.city === "string" ? req.query.city : "Lagos");
      where = and(where, sql`${lives.hostId} in (select id from users where lower(city) = lower(${city}))`)!;
    }
    if (tab === "New") where = and(where, gte(lives.startedAt, sql`now() - interval '45 minutes'`))!;
    // Lives where the host is playing a game.
    if (tab === "Games") {
      where = and(where, sql`(${lives.category} = 'Games' or exists (select 1 from game_matches gm where gm.live_id = ${lives.id} and gm.status in ('waiting', 'playing')))`)!;
    }
    // Lives in a PK battle right now.
    if (tab === "PK") {
      where = and(where, sql`${lives.id} in (select live_a from pk_battles where status in ('active', 'punishment') union select live_b from pk_battles where status in ('active', 'punishment'))`)!;
    }
    // Explore: only lives whose host is in this one country.
    const only = typeof req.query.country === "string" && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : null;
    if (only) where = and(where, sql`${lives.hostId} in (select id from users where country = ${only})`)!;
    if (typeof req.query.house === "string") {
      where = and(where, sql`${lives.houseId} in (select id from houses where slug = ${req.query.house} or id::text = ${req.query.house})`)!;
    }
    // Your country (or the ones asked for), to put its lives first.
    const picked = typeof req.query.countries === "string" ? req.query.countries.toUpperCase().split(",").filter((c) => /^[A-Z]{2}$/.test(c)).slice(0, 12) : null;
    const [[me], hidden] = await Promise.all([
      !picked && viewer ? db.select({ country: users.country }).from(users).where(eq(users.id, viewer)) : Promise.resolve([]),
      hiddenSet(viewer),
    ]);
    const first = picked ?? (me?.country ? [me.country] : []);
    // Creators in their Spotlight (every creator task done) come first.
    const spotlight = sql`case when (select u.spotlight_until from users u where u.id = ${lives.hostId}) > now() then 0 else 1 end`;
    const order = [spotlight, desc(lives.viewers), desc(lives.startedAt)] as const;
    let rows: (typeof lives.$inferSelect)[];
    if (first.length && !only && tab !== "Nearby" && tab !== "Following") {
      // Mostly lives from your own country, with popular lives from elsewhere mixed in: three
      // of yours, then one from somewhere else. When either runs out, the other fills the rest.
      const hostCountry = sql`(select u.country from users u where u.id = ${lives.hostId})`;
      const mine = sql`${hostCountry} in (${sql.join(first.map((c) => sql`${c}`), sql`, `)})`;
      const [local, elsewhere] = await Promise.all([
        db.select().from(lives).where(and(where, mine)).orderBy(...order).limit(60),
        db.select().from(lives).where(and(where, sql`not coalesce(${mine}, false)`)).orderBy(...order).limit(60),
      ]);
      rows = [];
      for (let i = 0, j = 0; rows.length < 60 && (i < local.length || j < elsewhere.length); ) {
        const takeLocal = i < local.length && (j >= elsewhere.length || rows.length % 4 !== 3);
        rows.push(takeLocal ? local[i++]! : elsewhere[j++]!);
      }
    } else {
      rows = await db.select().from(lives).where(where).orderBy(...order).limit(60);
    }
    res.json({ lives: (await liveViews(rows, viewer)).filter((l) => !hidden.has(l.host.id)) });
  });

  /** Where people are live right now: countries by how many lives, for Explore on Home. */
  router.get("/countries", async (_req, res) => {
    const rows = await memo("live-countries", 20_000, () => db
      .select({ code: users.country, lives: sql<number>`count(*)::int` })
      .from(lives)
      .innerJoin(users, eq(users.id, lives.hostId))
      .where(and(eq(lives.status, "live"), sql`${users.country} is not null`))
      .groupBy(users.country)
      .orderBy(desc(sql`count(*)`))
      .limit(100));
    res.json({ countries: rows });
  });

  router.get("/:id", async (req, res) => {
    const live = await liveOr404(req.params.id);
    const viewer = req.userId;
    // Everything for the room at once: each lookup is a trip to the database.
    const [[view], recent, stage, [mine], gifters, game, summary, points, ranks] = await Promise.all([
      liveViews([live], viewer),
      db
        .select()
        .from(liveMessages)
        .where(eq(liveMessages.liveId, live.id))
        .orderBy(desc(liveMessages.createdAt))
        .limit(40),
      stageOf(live.id),
      viewer ? db.select().from(liveStage).where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, viewer))) : Promise.resolve([]),
      topGifters(live.id),
      gameIn(live.id),
      live.status === "ended" ? summaryOf(live) : Promise.resolve(null),
      pointsIn(live.id),
      hourlyRanks(),
    ]);
    if (!view) throw notFound("live");
    const authors = await peopleByIds(recent.map((m) => m.userId ?? ""));
    res.json({
      live: view,
      isHost: viewer === live.hostId,
      topGifters: gifters,
      messages: recent.reverse().map((m) => ({ id: m.id, kind: m.kind, text: m.text, user: m.userId ? authors.get(m.userId) ?? null : null })),
      stage: { on: stage.on, requests: viewer === live.hostId ? stage.requests : [], invited: viewer === live.hostId ? stage.invited : [] },
      myStage: mine?.status ?? null,
      game,
      summary,
      /** Stars each person got from gifts in this live, by id: shown on their seat. */
      points,
      /** Where this live stands by gifts in the last hour, among lives on now (top 99). */
      hourlyRank: ranks.get(live.id) ?? null,
    });
  });

  /** Goes live. A person has one live at a time, so any other is ended first. */
  router.post("/", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({
        title: z.string().trim().max(80).nullish(),
        category: z.string().trim().max(30).default("Chat"),
        kind: z.enum(["solo", "group"]).default("solo"),
        house: z.string().nullish(),
        cover: z.string().nullish(),
        inviteToStage: z.boolean().default(false),
        seats: z.union([z.literal(4), z.literal(6), z.literal(9)]).nullish(),
        goal: goalSchema.nullish(),
      })
      .parse(req.body);
    const mine = await db.select({ id: lives.id }).from(lives).where(and(eq(lives.hostId, me), eq(lives.status, "live")));
    for (const other of mine) await endLive(other.id);
    let houseId: string | null = null;
    let houseName: string | null = null;
    if (body.house) {
      const [house] = await db.select().from(houses).where(sql`${houses.slug} = ${body.house} or ${houses.id}::text = ${body.house}`);
      if (!house) throw notFound("house");
      if (house.hostId !== me) throw new HttpError(403, "not_host", "Only the house's host can go live in it");
      houseId = house.id;
      houseName = house.name;
    }
    const cover = await claimUpload(me, body.cover, ["live"]);
    const [live] = await db
      .insert(lives)
      .values({
        hostId: me,
        title: body.title || null,
        category: body.category,
        kind: body.kind,
        houseId,
        cover,
        inviteToStage: body.kind === "group" && body.inviteToStage,
        seats: body.kind === "group" ? (body.seats ?? null) : null,
        goalText: body.goal?.text ?? null,
        goalTarget: body.goal?.target ?? null,
      })
      .returning();
    await callsService.openRoom(live!.id, ROOM);
    const media = await callsService.joinToken(live!.id, me, await hostName(me), { canPublish: true });
    // Followers hear about it, and a house's members when it's a house live.
    const fans = await db.select({ id: follows.followerId }).from(follows).where(eq(follows.followeeId, me));
    const members = houseId
      ? await db.select({ id: houseMembers.userId }).from(houseMembers).where(and(eq(houseMembers.houseId, houseId), eq(houseMembers.status, "member")))
      : [];
    const name = await hostName(me);
    await notify(
      [...new Set([...fans, ...members].map((f) => f.id))].map((id) => ({
        userId: id,
        actorId: me,
        kind: "live" as const,
        text: houseName ? `is live in ${houseName}${body.title ? `: ${body.title}` : ""}` : `is live${body.title ? `: ${body.title}` : ""}`,
        target: { live: live!.id },
      })),
      {
        title: `🔴 ${name} is live${houseName ? ` in ${houseName}` : ""}`,
        body: body.title ? `${body.title} · Tap to join` : "Come say hi before it ends",
        image: mediaUrl(cover),
        group: `live-${live!.id}`,
      },
    );
    const [view] = await liveViews([live!], me);
    res.status(201).json({ live: view, media });
  });

  /**
   * The host changes a setting while live: whether everyone who comes in is asked on stage,
   * how many seats the stage has, or the goal (null takes it down).
   */
  router.patch("/:id", requireAuth, async (req, res) => {
    const live = await liveOr404(req.params.id);
    if (live.hostId !== currentUserId(req)) throw new HttpError(403, "not_host", "Only the host can do this");
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    const body = z
      .object({ inviteToStage: z.boolean().optional(), seats: z.union([z.literal(4), z.literal(6), z.literal(9)]).optional(), goal: goalSchema.nullable().optional() })
      .parse(req.body);
    if ((body.inviteToStage || body.seats) && live.kind !== "group") throw new HttpError(400, "solo", "Only group lives have a stage");
    if (body.seats) {
      const onCount = await db.$count(liveStage, and(eq(liveStage.liveId, live.id), eq(liveStage.status, "on")));
      if (onCount > body.seats - 1) throw new HttpError(409, "too_many_on_stage", `${onCount} people are on stage. Take some off first.`);
    }
    const [updated] = await db
      .update(lives)
      .set({
        ...(body.inviteToStage !== undefined && { inviteToStage: body.inviteToStage }),
        ...(body.seats !== undefined && { seats: body.seats }),
        ...(body.goal !== undefined && { goalText: body.goal?.text ?? null, goalTarget: body.goal?.target ?? null }),
      })
      .where(eq(lives.id, live.id))
      .returning();
    const settings = {
      inviteToStage: updated!.kind === "group" && updated!.inviteToStage,
      seats: seatsOf(updated!),
      goal: updated!.goalText && updated!.goalTarget ? { text: updated!.goalText, target: updated!.goalTarget } : null,
    };
    publish(rooms.live(live.id), "live:settings", { liveId: live.id, ...settings });
    res.json(settings);
  });

  /** A token for the media room: host and guests on stage publish, everyone else watches. */
  router.post("/:id/token", async (req, res) => {
    const live = await liveOr404(req.params.id);
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    if (live.demo) return void res.json({ demo: true });
    const viewer = req.userId;
    if (viewer === live.hostId) {
      return void res.json({ media: await callsService.joinToken(live.id, viewer, await hostName(viewer), { canPublish: true }), role: "host" });
    }
    if (viewer) {
      const [seat] = await db
        .select()
        .from(liveStage)
        .where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, viewer), eq(liveStage.status, "on")));
      if (seat) {
        return void res.json({ media: await callsService.joinToken(live.id, viewer, await hostName(viewer), { canPublish: true }), role: "guest" });
      }
    }
    const identity = viewer ? `v-${viewer}` : `guest-${randomBytes(6).toString("hex")}`;
    const media = await callsService.joinToken(live.id, identity, "Viewer", { canPublish: false, canPublishData: false, hidden: true });
    res.json({ media, role: "viewer" });
  });

  router.post("/:id/heartbeat", requireAuth, async (req, res) => {
    const live = await liveOr404(req.params.id);
    if (live.hostId !== currentUserId(req)) throw new HttpError(403, "not_host", "Only the host can do this");
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    await db.update(lives).set({ hostSeenAt: sql`now()` }).where(eq(lives.id, live.id));
    // Creator task: half an hour in one live (real lives only).
    if (!live.demo && live.startedAt) bumpTask([live.hostId], "live30", (Date.now() - live.startedAt.getTime()) / 1000, "max");
    res.json({ ok: true, stars: live.stars, viewers: live.viewers });
  });

  router.post("/:id/end", requireAuth, async (req, res) => {
    const live = await liveOr404(req.params.id);
    if (live.hostId !== currentUserId(req)) throw new HttpError(403, "not_host", "Only the host can end the live");
    const ended = (await endLive(live.id)) ?? live;
    res.json({ summary: await summaryOf(ended) });
  });

  router.post("/:id/messages", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const live = await liveOr404(req.params.id);
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    const { text } = z.object({ text: z.string().trim().min(1).max(300) }).parse(req.body);
    const [message] = await db.insert(liveMessages).values({ liveId: live.id, userId: me, kind: "chat", text }).returning();
    bumpTask([me], "chat");
    const user = (await peopleByIds([me])).get(me) ?? null;
    const payload = { id: message!.id, kind: "chat", text, user };
    publish(rooms.live(live.id), "live:message", { liveId: live.id, ...payload });
    void mentionNudge(live.id, me, text);
    res.status(201).json(payload);
  });

  /** Sends a gift: coins leave the sender, Stars go to the host (or a guest on stage). */
  router.post("/:id/gifts", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const live = await liveOr404(req.params.id);
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    const body = z
      .object({ giftId: z.string(), count: z.number().int().min(1).max(99).default(1), to: z.uuid().nullish() })
      .parse(req.body);
    const gift = giftById(body.giftId);
    if (!gift) throw new HttpError(400, "bad_gift", "That gift doesn't exist");
    if (isPremiumGift(gift)) await requirePremium(me);
    let toId = live.hostId;
    if (body.to && body.to !== live.hostId) {
      const [seat] = await db
        .select()
        .from(liveStage)
        .where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, body.to), eq(liveStage.status, "on")));
      if (!seat) throw new HttpError(400, "not_on_stage", "They're not on stage any more");
      toId = body.to;
    }
    if (toId === me) throw new HttpError(400, "self", "You can't send yourself a gift");
    if (live.demo || (await isSample(toId))) throw new HttpError(403, "sample", SAMPLE_NO_COINS);
    const coins = gift.coins * body.count;
    const toName = await hostName(toId);
    const fromName = await hostName(me);
    const result = await db.transaction(async (tx) => {
      const paid = await spendForGift(tx, me, coins, "gift", `${gift.name}${body.count > 1 ? ` ×${body.count}` : ""} to ${toName}`);
      const earned = await earnFromGift(tx, toId, paid, "live_gift", `${gift.name}${body.count > 1 ? ` ×${body.count}` : ""} from ${fromName}`);
      await tx.insert(giftSends).values({ fromId: me, toId, liveId: live.id, giftId: gift.id, count: body.count, coins, bonusCoins: paid.fromBonus });
      const [updated] = await tx
        .update(lives)
        .set({ stars: sql`${lives.stars} + ${coins}` })
        .where(eq(lives.id, live.id))
        .returning({ stars: lives.stars });
      await tx.insert(liveMessages).values({
        liveId: live.id,
        userId: me,
        kind: "gift",
        text: `sent ${body.count > 1 ? `${body.count} ` : "a "}${gift.name}${body.count > 1 ? "s" : ""}${toId !== live.hostId ? ` to ${toName}` : ""}`,
      });
      return { paid, earned, liveStars: updated?.stars ?? 0 };
    });
    const [toPoints] = await db
      .select({ n: sql<number>`coalesce(sum(${giftSends.coins}),0)::int` })
      .from(giftSends)
      .where(and(eq(giftSends.liveId, live.id), eq(giftSends.toId, toId)));
    const from = (await peopleByIds([me])).get(me) ?? null;
    publish(rooms.live(live.id), "live:gift", {
      liveId: live.id,
      from,
      to: { id: toId, name: toName },
      gift,
      count: body.count,
      coins,
      liveStars: result.liveStars,
      /** Everything the person who got it has been gifted in this live: their seat's tally. */
      toPoints: toPoints?.n ?? coins,
    });
    announceWallet(me, { coins: result.paid.coins, bonusCoins: result.paid.bonusCoins });
    bumpTask([me], "gift");
    await scorePkGift(live.id, toId, coins).catch((err) => logger.error({ err }, "PK score failed"));
    if (result.earned) announceWallet(toId, { stars: result.earned.stars });
    if (coins >= 50) {
      // Bell only: they're in the live and see the gift land; a banner would cover it.
      await notify({ userId: toId, actorId: me, kind: "gift", text: `sent you ${body.count > 1 ? `${body.count} ${gift.name}s` : `a ${gift.name}`} in your live`, target: { user: me } }, false);
    }
    res.status(201).json({ coins: result.paid.coins, bonusCoins: result.paid.bonusCoins, liveStars: result.liveStars });
  });

  /**
   * Hearts: the app sends taps in small batches. Everyone in the live sees them float up, and
   * the live keeps a total. A few batches a second at most per person.
   */
  router.post("/:id/likes", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const live = await liveOr404(req.params.id);
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    const { count } = z.object({ count: z.number().int().min(1).max(30) }).parse(req.body);
    const gate = key("live-likes", live.id, me);
    const n = await redis.incr(gate);
    if (n === 1) await redis.expire(gate, 2);
    if (n > 4) return void res.json({ likes: live.likes });
    const [updated] = await db
      .update(lives)
      .set({ likes: sql`${lives.likes} + ${count}` })
      .where(eq(lives.id, live.id))
      .returning({ likes: lives.likes });
    const likes = updated?.likes ?? live.likes;
    publish(rooms.live(live.id), "live:likes", { liveId: live.id, from: me, count, likes });
    res.json({ likes });
  });

  /**
   * Who's watching (signed-in people), newest arrivals first, with where each stands on the
   * stage: the host's list for bringing someone up, and the audience list for everyone.
   */
  router.get("/:id/viewers", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const live = await liveOr404(req.params.id);
    const raw = await redis.get(key("live-audience", live.id));
    const ids = (raw ? (JSON.parse(raw) as string[]) : []).filter((u) => u !== live.hostId).slice(0, 200);
    const hidden = await hiddenSet(me);
    const seats = ids.length
      ? await db.select({ userId: liveStage.userId, status: liveStage.status }).from(liveStage).where(and(eq(liveStage.liveId, live.id), inArray(liveStage.userId, ids)))
      : [];
    const stageOf = new Map(seats.map((x) => [x.userId, x.status]));
    const people = await peopleByIds(ids.filter((u) => !hidden.has(u)));
    res.json({
      viewers: ids
        .filter((u) => people.has(u))
        .map((u) => ({ person: people.get(u)!, stage: stageOf.get(u) ?? null })),
    });
  });

  /**
   * A viewer asks to come on stage, or accepts the host's invitation. When the host asks
   * everyone up (inviteToStage), saying yes takes a free seat straight away; with the stage
   * full it waits as a request.
   */
  router.post("/:id/stage/request", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const live = await liveOr404(req.params.id);
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    if (live.kind !== "group") throw new HttpError(400, "solo", "This is a solo live");
    if (live.demo) throw new HttpError(400, "sample", "Sample lives have no stage");
    if (live.hostId === me) throw new HttpError(400, "host", "You're the host");
    const [seat] = await db.select().from(liveStage).where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, me)));
    let status: "requested" | "on" = "requested";
    const onCount = await db.$count(liveStage, and(eq(liveStage.liveId, live.id), eq(liveStage.status, "on")));
    if (seat?.status === "invited" || seat?.status === "on") {
      if (seat.status !== "on" && onCount >= guestRoom(live)) throw new HttpError(409, "stage_full", "The stage is full");
      status = "on";
      await db.update(liveStage).set({ status: "on" }).where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, me)));
    } else if (live.inviteToStage && onCount < guestRoom(live)) {
      status = "on";
      await db
        .insert(liveStage)
        .values({ liveId: live.id, userId: me, status })
        .onConflictDoUpdate({ target: [liveStage.liveId, liveStage.userId], set: { status } });
    } else {
      await db.insert(liveStage).values({ liveId: live.id, userId: me, status: "requested" }).onConflictDoNothing();
    }
    await announceStage(live.id);
    res.json({ status });
  });

  /** The host brings someone up: accepts their request, or invites them. */
  router.post("/:id/stage/:userId/accept", requireAuth, async (req, res) => {
    const live = await liveOr404(req.params.id);
    if (live.hostId !== currentUserId(req)) throw new HttpError(403, "not_host", "Only the host can do this");
    if (live.status !== "live") throw new HttpError(410, "ended", "This live has ended");
    if (live.kind !== "group") throw new HttpError(400, "solo", "Only group lives have a stage");
    const userId = parseId(req.params.userId, "person");
    const [seat] = await db.select().from(liveStage).where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, userId)));
    let status: "invited" | "on" = "invited";
    if (seat?.status === "requested") {
      const onCount = await db.$count(liveStage, and(eq(liveStage.liveId, live.id), eq(liveStage.status, "on")));
      if (onCount >= guestRoom(live)) throw new HttpError(409, "stage_full", "The stage is full");
      status = "on";
      await db.update(liveStage).set({ status }).where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, userId)));
    } else if (!seat) {
      await db.insert(liveStage).values({ liveId: live.id, userId, status });
    } else {
      status = seat.status === "on" ? "on" : "invited";
    }
    const host = await hostName(live.hostId);
    publish(rooms.user(userId), status === "on" ? "stage:accepted" : "stage:invited", { liveId: live.id, host });
    if (status === "invited") {
      await pushOnly(userId, { title: `🎤 ${host} invited you on stage`, body: "Tap to join the live and go on stage", category: "lives", from: live.hostId, target: { live: live.id } });
    }
    await announceStage(live.id);
    res.json({ status });
  });

  /** Leaves the stage (a guest), or takes someone off it / declines them (the host). */
  router.delete("/:id/stage/:userId", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const live = await liveOr404(req.params.id);
    const userId = req.params.userId === "me" ? me : parseId(req.params.userId, "person");
    if (userId !== me && live.hostId !== me) throw new HttpError(403, "not_host", "Only the host can do this");
    const [removed] = await db
      .delete(liveStage)
      .where(and(eq(liveStage.liveId, live.id), eq(liveStage.userId, userId)))
      .returning();
    if (removed?.status === "on" && !live.demo) await callsService.removeParticipant(live.id, userId).catch(() => {});
    if (userId !== me) publish(rooms.user(userId), "stage:removed", { liveId: live.id });
    await announceStage(live.id);
    res.json({ ok: true });
  });

  return router;
}

/** Lives a person hosted, newest first, with what each earned: for the earnings screen. */
export async function pastLives(userId: string, limit = 20) {
  const rows = await db
    .select()
    .from(lives)
    .where(and(eq(lives.hostId, userId), ne(lives.status, "live")))
    .orderBy(desc(lives.startedAt))
    .limit(limit);
  return rows.map((l) => ({
    id: l.id,
    title: l.title,
    startedAt: l.startedAt.toISOString(),
    seconds: Math.round(((l.endedAt ?? new Date()).getTime() - l.startedAt.getTime()) / 1000),
    stars: l.stars,
    peakViewers: l.peakViewers,
  }));
}
