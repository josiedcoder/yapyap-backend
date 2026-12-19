import { and, asc, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { bumpTask } from "../lib/tasks.js";
import { Router, type Request } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { blocks, events, follows, houseMembers, houses, lives, profileVisits, pushTokens, reports, stories, users } from "../db/schema.js";
import { eventViews } from "./events.js";
import { houseViews, listable } from "./houses.js";
import { cleanInterests } from "../lib/interests.js";
import { jobOf } from "../lib/jobs.js";
import { findPlace, placeById, placeNear, searchPlaces } from "../lib/places.js";
import { HttpError, notFound } from "../lib/errors.js";
import { compact } from "../lib/format.js";
import { claimUpload, deleteUserMedia, isVideoKey } from "../lib/uploads.js";
import { handleIdeas, meView } from "../lib/me.js";
import { isPremium } from "../lib/chats.js";
import { grantMonthlyCoins, startBoost } from "../lib/premium.js";
import { ID_TYPES, recheckPhoto, requestVerification, verificationStatus } from "../lib/verify.js";
import { config } from "../config.js";
import { notify } from "../lib/notify.js";
import { visitNudge } from "../lib/nudges.js";
import { logger } from "../logger.js";
import { rankBadges } from "../lib/ranks.js";
import { PUSH_CATEGORIES } from "../lib/push.js";
import { countryCode, handleSchema } from "../lib/params.js";
import { followingSet, galleryOf, hiddenSet, peopleByIds, type Person } from "../lib/views.js";
import { hiddenPair, isAdmin } from "../lib/admin.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { mediaUrl } from "../storage.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A user by id or handle, or 404. */
export async function findUser(idOrHandle: string) {
  const value = String(idOrHandle).replace(/^@/, "").toLowerCase();
  const [user] = await db
    .select()
    .from(users)
    .where(UUID.test(value) ? eq(users.id, value) : eq(users.handle, value));
  if (!user) throw notFound("person");
  return user;
}

export async function momentsOf(userId: string, limit = 12) {
  const rows = await db.select().from(stories).where(eq(stories.userId, userId)).orderBy(desc(stories.createdAt)).limit(limit);
  return rows.map((s) => ({
    id: s.id,
    image: mediaUrl(s.kind === "image" ? s.media : s.poster),
    video: s.kind === "video" ? mediaUrl(s.media) : null,
  }));
}

const MAX_PHOTOS = 9;
const MAX_VIDEOS = 3;

export function meRoutes() {
  const router = Router();
  router.use(requireAuth);

  router.get("/", async (req, res) => {
    const me = currentUserId(req);
    await grantMonthlyCoins(me);
    res.json(await meView(me));
  });

  /** Where their blue tick request stands. */
  router.get("/verification", async (req, res) => {
    res.json(await verificationStatus(currentUserId(req)));
  });

  /** Asking for the blue tick: the face-steps video and an ID photo, for an admin to check. */
  router.post("/verification", async (req, res) => {
    const me = currentUserId(req);
    // App versions from before the review flow send two selfies.
    if (req.body?.straight) throw new HttpError(426, "update_app", "Update YapLive to get verified. It now takes a short face video and a photo of your ID.");
    const body = z
      .object({ video: z.string().min(1).max(300), idPhoto: z.string().min(1).max(300), idType: z.enum(ID_TYPES) })
      .parse(req.body);
    const video = (await claimUpload(me, body.video, ["kyc"]))!;
    const idPhoto = (await claimUpload(me, body.idPhoto, ["kyc"]))!;
    if (!isVideoKey(video)) throw new HttpError(400, "bad_video", "Record the face steps as a video.");
    if (isVideoKey(idPhoto)) throw new HttpError(400, "bad_id", "Add a photo of your ID.");
    await requestVerification(me, { video, idPhoto, idType: body.idType });
    res.json(await verificationStatus(me));
  });

  /** Sign-up's username step: is this one free? (Yours counts as free.) */
  router.get("/handle-check", async (req, res) => {
    const parsed = handleSchema.safeParse(String(req.query.handle ?? "").trim().toLowerCase().replace(/^@/, ""));
    if (!parsed.success) return void res.json({ available: false, reason: parsed.error.issues[0]?.message ?? "Not a valid username" });
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.handle, parsed.data));
    res.json({ available: !taken || taken.id === currentUserId(req), reason: taken && taken.id !== currentUserId(req) ? "That username is taken" : null });
  });

  /** Sign-up's username step: free usernames from your name (or ?name= while you type one). */
  router.get("/handle-suggest", async (req, res) => {
    const me = currentUserId(req);
    let name = String(req.query.name ?? "").slice(0, 60).trim();
    if (!name) {
      const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
      name = row?.name ?? "";
    }
    res.json({ suggestions: await handleIdeas(name, me) });
  });

  /** Premium's weekly Discover boost. */
  router.post("/boost", async (req, res) => {
    res.json({ boost: await startBoost(currentUserId(req)) });
  });

  /** Free Premium for 30 days while test top-ups are on, until the stores sell it. */
  router.post("/premium/test", async (req, res) => {
    if (config.TEST_TOPUP !== "on") throw new HttpError(403, "premium_off", "Premium isn't on sale yet");
    const me = currentUserId(req);
    await db
      .update(users)
      .set({ premiumUntil: sql`greatest(coalesce(${users.premiumUntil}, now()), now()) + interval '30 days'` })
      .where(eq(users.id, me));
    await grantMonthlyCoins(me);
    res.json(await meView(me));
  });

  router.patch("/", async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({
        name: z.string().trim().min(1).max(60).optional(),
        handle: handleSchema.optional(),
        bio: z.string().trim().max(300).optional(),
        city: z.string().trim().max(60).nullish(),
        country: countryCode.nullish(),
        town: z.string().trim().max(60).nullish(),
        region: z.string().trim().max(60).nullish(),
        /** A place picked from the list (GET /me/places): sets city, region and country. */
        placeId: z.number().int().positive().optional(),
        interests: z.array(z.string().max(40)).max(30).transform(cleanInterests).optional(),
        discoverable: z.boolean().optional(),
        hideFollows: z.boolean().optional(),
        hideLastSeen: z.boolean().optional(),
        gender: z.enum(["woman", "man"]).optional(),
        nationality: z.string().trim().max(60).nullish(),
        job: z.string().trim().max(60).nullish(),
        languages: z.string().trim().max(120).nullish(),
        avatar: z.string().nullish(),
        photo: z.string().nullish(),
        /** The whole gallery, in order: keys already in it, or new uploads. */
        photos: z.array(z.string().min(1).max(300)).max(MAX_PHOTOS).optional(),
        giftToMessage: z.number().int().min(1).max(10000).nullish(),
        profileDone: z.boolean().optional(),
      })
      .parse(req.body);
    if (body.handle) {
      const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.handle, body.handle));
      if (taken && taken.id !== me) throw new HttpError(409, "handle_taken", "That username is taken");
    }
    const [before] = await db
      .select({ photo: users.photo, avatar: users.avatar, verifiedAt: users.verifiedAt, job: users.job, city: users.city, town: users.town, country: users.country })
      .from(users)
      .where(eq(users.id, me));
    // Places come from the list (or the phone's position, POST /me/location), never typed in.
    // Older apps still send typed names: those must be listed places too.
    const { placeId, city, town, region: _region, country, ...fields } = body;
    let where: { city: string | null; town: string | null; region: string | null; country: string | null } | undefined;
    if (placeId) {
      const picked = placeById(placeId);
      if (!picked) throw new HttpError(400, "place_unknown", "Pick your city from the list");
      where = { city: picked.name, town: null, region: picked.region || null, country: picked.country };
    } else if ((city !== undefined && city !== before?.city) || (town !== undefined && town !== before?.town) || (country !== undefined && country !== before?.country)) {
      const inCountry = country !== undefined ? country : (before?.country ?? null);
      const cityName = city !== undefined ? city : (before?.city ?? null);
      const listed = cityName ? findPlace(inCountry, cityName) : null;
      if (cityName && !listed) throw new HttpError(400, "place_unknown", "Pick your city from the list");
      const townName = town !== undefined ? town : (before?.town ?? null);
      const listedTown = townName ? findPlace(inCountry, townName) : null;
      where = { city: listed?.name ?? null, town: listedTown && listedTown.id !== listed?.id ? listedTown.name : null, region: listed?.region || null, country: inCountry };
    }
    // Jobs are picked from a list, so profiles can't carry ads or links. Older free-text jobs stay until changed.
    if (body.job && body.job !== before?.job) {
      const listed = jobOf(body.job);
      if (!listed) throw new HttpError(400, "job_unknown", "Pick a job from the list");
      body.job = listed;
    }
    const avatar = body.avatar ? await claimUpload(me, body.avatar, ["avatar"]) : body.avatar;
    let photo = body.photo ? await claimUpload(me, body.photo, ["photo", "avatar"]) : body.photo;
    let photos: string[] | undefined;
    if (body.photos) {
      const [current] = await db.select({ photos: users.photos, photo: users.photo }).from(users).where(eq(users.id, me));
      const kept = new Set([...(current?.photos ?? []), current?.photo].filter(Boolean));
      photos = [];
      for (const key of new Set(body.photos)) photos.push(kept.has(key) ? key : (await claimUpload(me, key, ["photo", "avatar", "clip"]))!);
      if (photos.filter(isVideoKey).length > MAX_VIDEOS) throw new HttpError(400, "too_many_videos", `You can add up to ${MAX_VIDEOS} videos`);
      // The first photo (not video) is the one on Discover.
      photo = photos.find((k) => !isVideoKey(k)) ?? null;
    } else if (photo) {
      // An app that only knows the single cover photo: put it first in the gallery.
      const [current] = await db.select({ photos: users.photos }).from(users).where(eq(users.id, me));
      photos = [photo, ...(current?.photos ?? []).slice(1)].slice(0, MAX_PHOTOS);
    }
    // Everyone has at least one photo: sign-up can't finish without one.
    if (body.profileDone) {
      const hasPhoto = (avatar !== undefined ? avatar : before?.avatar) || (photo !== undefined ? photo : before?.photo) || photos?.length;
      if (!hasPhoto) throw new HttpError(400, "photo_required", "Add a photo of yourself first");
    }
    await db
      .update(users)
      .set({
        ...fields,
        ...where,
        ...(avatar !== undefined && { avatar }),
        ...(photo !== undefined && { photo }),
        ...(photos && { photos }),
      })
      .where(eq(users.id, me));
    // A new face in the main photo or avatar loses the selfie tick.
    if (before?.verifiedAt) {
      if (photo !== undefined) await recheckPhoto(me, before.photo, photo);
      if (avatar !== undefined) await recheckPhoto(me, before.avatar, avatar);
    }
    res.json(await meView(me));
  });

  /** Listed cities and towns in a country, for the place picker: biggest first. */
  router.get("/places", async (req, res) => {
    const country = countryCode.parse(String(req.query.country ?? "").toUpperCase());
    const q = String(req.query.q ?? "").slice(0, 60);
    res.json({ places: searchPlaces(country, q, 25).map((p) => ({ id: p.id, name: p.name, region: p.region || null, country: p.country })) });
  });

  /**
   * Where the phone is, as listed names: set at sign-up and refreshed each time the app opens.
   * The position only picks the nearest place; it isn't kept.
   */
  router.post("/location", async (req, res) => {
    const me = currentUserId(req);
    const { lat, lon } = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).parse(req.body);
    const found = placeNear(lat, lon);
    if (!found) throw new HttpError(404, "place_unknown", "Couldn’t find a town near you. Pick it from the list.");
    await db
      .update(users)
      .set({ city: found.city.name, town: found.town?.name ?? null, region: found.city.region || null, country: found.city.country })
      .where(eq(users.id, me));
    res.json(await meView(me));
  });

  /** Deletes the account and everything in it, as the App Store requires. */
  router.delete("/", async (req, res) => {
    const me = currentUserId(req);
    await db.delete(users).where(eq(users.id, me));
    await deleteUserMedia(me);
    res.status(204).end();
  });

  /** This phone's push token. A phone belongs to whoever signed in on it last. */
  router.put("/push-token", async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({ token: z.string().trim().min(20).max(4096), platform: z.enum(["ios", "android"]), sandbox: z.boolean().default(false) })
      .parse(req.body);
    await db
      .insert(pushTokens)
      .values({ token: body.token, userId: me, platform: body.platform, sandbox: body.sandbox })
      .onConflictDoUpdate({ target: pushTokens.token, set: { userId: me, platform: body.platform, sandbox: body.sandbox, updatedAt: sql`now()` } });
    res.json({ registered: true });
  });

  /** Signing out (or turning pushes off) stops this phone getting this account's pushes. */
  router.delete("/push-token", async (req, res) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(req.body ?? {});
    await db.delete(pushTokens).where(and(eq(pushTokens.token, token), eq(pushTokens.userId, currentUserId(req))));
    res.status(204).end();
  });

  /** Which kinds of push this account gets. The bell in the app always gets everything. */
  router.get("/notification-settings", async (req, res) => {
    const [row] = await db.select({ muted: users.pushMuted }).from(users).where(eq(users.id, currentUserId(req)));
    res.json({ settings: Object.fromEntries(PUSH_CATEGORIES.map((c) => [c, !row?.muted.includes(c)])) });
  });

  router.patch("/notification-settings", async (req, res) => {
    const me = currentUserId(req);
    const changes = z.partialRecord(z.enum(PUSH_CATEGORIES), z.boolean()).parse(req.body);
    const [row] = await db.select({ muted: users.pushMuted }).from(users).where(eq(users.id, me));
    const muted = new Set(row?.muted ?? []);
    for (const [category, on] of Object.entries(changes)) {
      if (on) muted.delete(category);
      else muted.add(category);
    }
    await db.update(users).set({ pushMuted: [...muted] }).where(eq(users.id, me));
    res.json({ settings: Object.fromEntries(PUSH_CATEGORIES.map((c) => [c, !muted.has(c)])) });
  });

  router.get("/blocked", async (req, res) => {
    const rows = await db.select({ id: blocks.blockedId }).from(blocks).where(eq(blocks.blockerId, currentUserId(req))).orderBy(desc(blocks.createdAt));
    const people = await peopleByIds(rows.map((r) => r.id));
    res.json({ people: rows.map((r) => people.get(r.id)).filter(Boolean) });
  });

  router.get("/visitors", async (req, res) => {
    const me = currentUserId(req);
    // Without Premium: how many, never who.
    if (!(await isPremium(me))) {
      const [n] = await db
        .select({
          all: sql<number>`count(*)::int`,
          week: sql<number>`(count(*) filter (where ${profileVisits.at} > now() - interval '7 days'))::int`,
          lives: sql<number>`(count(*) filter (where ${profileVisits.via} = 'live'))::int`,
        })
        .from(profileVisits)
        .where(eq(profileVisits.userId, me));
      return void res.json({ locked: true, counts: { all: n?.all ?? 0, week: n?.week ?? 0, lives: n?.lives ?? 0 }, visitors: [] });
    }
    const rows = await db
      .select()
      .from(profileVisits)
      .where(eq(profileVisits.userId, me))
      .orderBy(desc(profileVisits.at))
      .limit(100);
    const [people, hidden] = await Promise.all([peopleByIds(rows.map((r) => r.visitorId)), hiddenSet(me)]);
    res.json({
      locked: false,
      visitors: rows
        .filter((r) => people.has(r.visitorId) && !hidden.has(r.visitorId))
        .map((r) => ({ person: people.get(r.visitorId)!, at: r.at.toISOString(), via: r.via })),
    });
  });

  return router;
}

export function userRoutes() {
  const router = Router();

  /** Their places in the Rankings top 10s, for badges on the profile. */
  router.get("/:id/ranks", async (req, res) => {
    const user = await findUser(req.params.id);
    res.json({ ranks: await rankBadges(user.id) });
  });

  /**
   * The small card a tap on a name opens (in a live's chat, a seat): who they are and the
   * follow state, without the whole profile, and not counted as a profile visit.
   */
  router.get("/:id/card", async (req, res) => {
    const viewer = req.userId;
    const [user, admin] = await Promise.all([findUser(req.params.id), isAdmin(viewer)]);
    const other = !!viewer && viewer !== user.id;
    const [hidden, [counts], people, [live], isFollowing] = await Promise.all([
      other && !admin ? hiddenPair(viewer!, user.id) : Promise.resolve(false),
      db
        .select({
          followers: sql<number>`(${users.baseFollowers} + (select count(*)::int from ${follows} where ${follows.followeeId} = ${user.id}))`,
          following: sql<number>`(select count(*)::int from ${follows} where ${follows.followerId} = ${user.id})`,
        })
        .from(users)
        .where(eq(users.id, user.id)),
      peopleByIds([user.id]),
      db
        .select({ id: lives.id })
        .from(lives)
        .where(and(eq(lives.hostId, user.id), eq(lives.status, "live"))),
      other ? followingSet(viewer, [user.id]).then((f) => f.has(user.id)) : Promise.resolve(false),
    ]);
    if (hidden) throw notFound("person");
    res.json({
      person: people.get(user.id)!,
      bio: user.bio,
      followers: compact(counts?.followers ?? 0),
      following: compact(counts?.following ?? 0),
      starsEarned: compact(user.starsTotal),
      isFollowing,
      liveId: live?.id ?? null,
      isMe: viewer === user.id,
    });
  });

  router.get("/:id", async (req, res) => {
    const viewer = req.userId;
    const [user, admin] = await Promise.all([findUser(req.params.id), isAdmin(viewer)]);
    const other = !!viewer && viewer !== user.id;
    // Everything else at once: each lookup is a trip to the database.
    const memberOf = db.select({ id: houseMembers.houseId }).from(houseMembers).where(and(eq(houseMembers.userId, user.id), eq(houseMembers.status, "member")));
    const [hidden, [counts], people, [live], isFollowing, followsYou, blockRows, eventRows, houseRows, moments] = await Promise.all([
      // Accounts an admin hid from each other can't find each other's profiles.
      other && !admin ? hiddenPair(viewer!, user.id) : Promise.resolve(false),
      db
        .select({
          followers: sql<number>`(${users.baseFollowers} + (select count(*)::int from ${follows} where ${follows.followeeId} = ${user.id}))`,
          following: sql<number>`(select count(*)::int from ${follows} where ${follows.followerId} = ${user.id})`,
        })
        .from(users)
        .where(eq(users.id, user.id)),
      peopleByIds([user.id]),
      db
        .select({ id: lives.id })
        .from(lives)
        .where(and(eq(lives.hostId, user.id), eq(lives.status, "live"))),
      other ? followingSet(viewer, [user.id]).then((f) => f.has(user.id)) : Promise.resolve(false),
      other ? followingSet(user.id, [viewer!]).then((f) => f.has(viewer!)) : Promise.resolve(false),
      other ? db.select({ id: blocks.blockedId }).from(blocks).where(and(eq(blocks.blockerId, viewer!), eq(blocks.blockedId, user.id))) : Promise.resolve([]),
      db
        .select()
        .from(events)
        .where(and(eq(events.hostId, user.id), gte(events.startsAt, sql`now() - interval '6 hours'`)))
        .orderBy(asc(events.startsAt))
        .limit(10),
      db
        .select()
        .from(houses)
        .where(or(eq(houses.hostId, user.id), inArray(houses.id, memberOf)))
        .orderBy(desc(houses.createdAt))
        .limit(10),
      momentsOf(user.id),
    ]);
    if (hidden) throw notFound("person");
    const person = people.get(user.id)!;
    const blocked = blockRows.length > 0;
    // Admins looking into an account don't show up in its visitors. Recorded on the side.
    if (other && !admin) {
      const via = typeof req.query.via === "string" ? req.query.via.slice(0, 40) : null;
      void db
        .insert(profileVisits)
        .values({ userId: user.id, visitorId: viewer!, via })
        .onConflictDoUpdate({ target: [profileVisits.userId, profileVisits.visitorId], set: { at: sql`now()`, via } })
        .then(() => visitNudge(user.id, viewer!))
        .catch((err) => logger.warn({ err }, "couldn't record a profile visit"));
    }
    const [eventList, houseList] = await Promise.all([eventViews(eventRows, viewer), houseViews(houseRows, viewer)]);
    res.json({
      person,
      // Photos only, for app versions from before videos; `gallery` has both.
      photos: galleryOf(user).filter((g) => !g.video).map((g) => g.url),
      gallery: galleryOf(user),
      pk: { wins: user.pkWins, streak: user.pkStreak },
      events: eventList,
      houses: houseList.filter(listable),
      bio: user.bio,
      interests: user.interests,
      following: compact(counts?.following ?? 0),
      followers: compact(counts?.followers ?? 0),
      starsEarned: compact(user.starsTotal),
      giftsSent: compact(user.coinsSpent),
      joined: `Joined ${user.createdAt.toLocaleDateString("en-GB", { month: "long", year: "numeric" })}`,
      languages: user.languages ?? "English",
      moments,
      giftToMessage: null,
      isFollowing,
      followsYou,
      blocked,
      // Their followers and following lists are private (the counts still show).
      followsHidden: user.hideFollows && viewer !== user.id && !admin,
      liveId: live?.id ?? null,
      isMe: viewer === user.id,
    });
  });

  async function listOf(rows: { id: string }[], viewer?: string) {
    const [people, following, hidden] = await Promise.all([
      peopleByIds(rows.map((r) => r.id)),
      followingSet(viewer, rows.map((r) => r.id)),
      hiddenSet(viewer),
    ]);
    return rows
      .filter((r) => people.has(r.id) && !hidden.has(r.id))
      .map((r) => ({ person: people.get(r.id)! as Person, isFollowing: following.has(r.id) }));
  }

  /** A person whose lists the viewer may open, or null when they keep them private. */
  async function listOwner(req: Request) {
    const user = await findUser(String(req.params.id));
    const viewer = req.userId;
    if (viewer && viewer !== user.id && (await hiddenPair(viewer, user.id)) && !(await isAdmin(viewer))) throw notFound("person");
    if (user.hideFollows && viewer !== user.id && !(await isAdmin(viewer))) return null;
    return user;
  }

  router.get("/:id/followers", async (req, res) => {
    const user = await listOwner(req);
    if (!user) return void res.json({ people: [], hidden: true });
    const rows = await db
      .select({ id: follows.followerId })
      .from(follows)
      .where(eq(follows.followeeId, user.id))
      .orderBy(desc(follows.createdAt))
      .limit(200);
    res.json({ people: await listOf(rows, req.userId), hidden: false });
  });

  router.get("/:id/following", async (req, res) => {
    const user = await listOwner(req);
    if (!user) return void res.json({ people: [], hidden: true });
    const rows = await db
      .select({ id: follows.followeeId })
      .from(follows)
      .where(eq(follows.followerId, user.id))
      .orderBy(desc(follows.createdAt))
      .limit(200);
    res.json({ people: await listOf(rows, req.userId), hidden: false });
  });

  router.post("/:id/follow", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const user = await findUser(req.params.id);
    if (user.id === me) throw new HttpError(400, "self", "You can't follow yourself");
    if (await hiddenPair(me, user.id)) throw notFound("person");
    const added = await db.insert(follows).values({ followerId: me, followeeId: user.id }).onConflictDoNothing().returning();
    if (added.length) {
      bumpTask([me], "follow");
      // Counts toward the "new followers" of a live they're in right now.
      await db
        .update(lives)
        .set({ newFollowers: sql`${lives.newFollowers} + 1` })
        .where(and(eq(lives.hostId, user.id), eq(lives.status, "live")));
      const [actor] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
      await notify({ userId: user.id, actorId: me, kind: "follow", text: "started following you", target: { user: me } }, { title: "👋 New follower" });
      void actor;
    }
    res.json({ isFollowing: true });
  });

  router.delete("/:id/follow", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const user = await findUser(req.params.id);
    await db.delete(follows).where(and(eq(follows.followerId, me), eq(follows.followeeId, user.id)));
    res.json({ isFollowing: false });
  });

  router.post("/:id/block", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const user = await findUser(req.params.id);
    if (user.id === me) throw new HttpError(400, "self", "You can't block yourself");
    await db.insert(blocks).values({ blockerId: me, blockedId: user.id }).onConflictDoNothing();
    await db
      .delete(follows)
      .where(sql`(${follows.followerId} = ${me} and ${follows.followeeId} = ${user.id}) or (${follows.followerId} = ${user.id} and ${follows.followeeId} = ${me})`);
    res.json({ blocked: true });
  });

  router.delete("/:id/block", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const user = await findUser(req.params.id);
    await db.delete(blocks).where(and(eq(blocks.blockerId, me), eq(blocks.blockedId, user.id)));
    res.json({ blocked: false });
  });

  return router;
}

export function reportRoutes() {
  const router = Router();
  router.post("/", requireAuth, async (req, res) => {
    const body = z
      .object({
        subject: z.enum(["user", "live", "story", "message", "house_post", "event", "house"]),
        subjectId: z.string().min(1).max(100),
        reason: z.string().trim().min(1).max(500),
      })
      .parse(req.body);
    await db.insert(reports).values({ ...body, reporterId: currentUserId(req) });
    res.status(201).json({ ok: true });
  });
  return router;
}
