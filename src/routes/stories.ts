import { and, desc, eq, gt, inArray, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { stories, storyViews, users } from "../db/schema.js";
import { notFound } from "../lib/errors.js";
import { isPremium } from "../lib/chats.js";
import { premiumRequired } from "../lib/premium.js";
import { ago } from "../lib/format.js";
import { countryCode, parseId } from "../lib/params.js";
import { claimUpload, isVideoKey } from "../lib/uploads.js";
import { followerCount, followingSet, hiddenSet, peopleByIds } from "../lib/views.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { mediaUrl } from "../storage.js";
import { findUser } from "./users.js";

type StoryRow = typeof stories.$inferSelect;

function frameOf(s: StoryRow) {
  return {
    id: s.id,
    image: mediaUrl(s.kind === "image" ? s.media : s.poster),
    video: s.kind === "video" ? mediaUrl(s.media) : null,
    caption: s.caption,
    ago: ago(s.createdAt),
  };
}

/** People with stories up now: unseen first, people you follow before others. */
async function storyRail(viewer?: string) {
  const active = await db
    .select({ userId: stories.userId, latest: sql<Date>`max(${stories.createdAt})`, ids: sql<string[]>`array_agg(${stories.id})` })
    .from(stories)
    .where(gt(stories.expiresAt, sql`now()`))
    .groupBy(stories.userId)
    .orderBy(desc(sql`max(${stories.createdAt})`))
    .limit(40);
  const hidden = await hiddenSet(viewer);
  const people = await peopleByIds(active.map((a) => a.userId));
  const following = await followingSet(viewer, active.map((a) => a.userId));
  // People hidden from Discover still share stories with their followers.
  const findable = new Set(
    active.length ? (await db.select({ id: users.id }).from(users).where(and(users.discoverable, inArray(users.id, active.map((a) => a.userId))))).map((r) => r.id) : [],
  );
  const seenIds = viewer
    ? new Set(
        (
          await db
            .select({ id: storyViews.storyId })
            .from(storyViews)
            .where(and(eq(storyViews.userId, viewer), inArray(storyViews.storyId, active.flatMap((a) => a.ids).length ? active.flatMap((a) => a.ids) : ["00000000-0000-0000-0000-000000000000"])))
        ).map((r) => r.id),
      )
    : new Set<string>();
  return active
    .filter((a) => people.has(a.userId) && !hidden.has(a.userId) && (findable.has(a.userId) || following.has(a.userId) || a.userId === viewer))
    .map((a) => ({
      id: a.userId,
      person: people.get(a.userId)!,
      seen: a.ids.every((id) => seenIds.has(id)),
      following: following.has(a.userId),
      mine: a.userId === viewer,
    }))
    .sort((x, y) => Number(y.mine) - Number(x.mine) || Number(x.seen) - Number(y.seen) || Number(y.following) - Number(x.following));
}

export function storyRoutes() {
  const router = Router();

  router.get("/", async (req, res) => {
    res.json({ stories: await storyRail(req.userId) });
  });

  /** One person's stories: those up now, or their latest few if none are. */
  router.get("/:userId", async (req, res) => {
    const user = await findUser(req.params.userId);
    let rows = await db
      .select()
      .from(stories)
      .where(and(eq(stories.userId, user.id), gt(stories.expiresAt, sql`now()`)))
      .orderBy(stories.createdAt);
    if (!rows.length) {
      rows = (await db.select().from(stories).where(eq(stories.userId, user.id)).orderBy(desc(stories.createdAt)).limit(5)).reverse();
    }
    const person = (await peopleByIds([user.id])).get(user.id)!;
    res.json({ person, frames: rows.map(frameOf), isMine: req.userId === user.id });
  });

  router.post("/", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({ media: z.string(), poster: z.string().nullish(), caption: z.string().trim().max(200).nullish() })
      .parse(req.body);
    const media = (await claimUpload(me, body.media, ["story"]))!;
    const poster = body.poster ? await claimUpload(me, body.poster, ["story"]) : null;
    const [story] = await db
      .insert(stories)
      .values({ userId: me, media, poster, kind: isVideoKey(media) ? "video" : "image", caption: body.caption || null })
      .returning();
    res.status(201).json(frameOf(story!));
  });

  router.post("/view/:storyId", async (req, res) => {
    if (req.userId) {
      await db
        .insert(storyViews)
        .values({ storyId: parseId(req.params.storyId, "story"), userId: req.userId })
        .onConflictDoNothing()
        .catch(() => {});
    }
    res.json({ ok: true });
  });

  router.delete("/item/:storyId", requireAuth, async (req, res) => {
    const [gone] = await db
      .delete(stories)
      .where(and(eq(stories.id, parseId(req.params.storyId, "story")), eq(stories.userId, currentUserId(req))))
      .returning();
    if (!gone) throw notFound("story");
    res.status(204).end();
  });

  return router;
}

const PEOPLE_PAGE = 30;
/** Premium members on a Discover boost come first. */
const boostedFirst = desc(sql`coalesce(${users.boostUntil} > now(), false)`);

export function discoverRoutes() {
  const router = Router();

  const placeOf = async (viewer?: string) => {
    const [me] = viewer ? await db.select({ city: users.city, town: users.town, gender: users.gender }).from(users).where(eq(users.id, viewer)) : [];
    return { city: me?.city || null, town: me?.town || null, wants: wantedGender(me?.gender) };
  };
  /** Women see men and men see women. Guests, and anyone who hasn't said, see everyone. */
  const wantedGender = (gender?: string | null) => (gender === "man" ? "woman" : gender === "woman" ? "man" : null);
  const ofGender = (wants: string | null) => (wants ? eq(users.gender, wants) : undefined);
  /** The filter's choice (?show=women|men|everyone) wins over the default. */
  const showSchema = z.enum(["women", "men", "everyone"]).optional();
  const wantsFor = (show: z.infer<typeof showSchema>, fallback: string | null) =>
    show === "everyone" ? null : show === "women" ? "woman" : show === "men" ? "man" : fallback;

  /** The stories row, and people in your city for "People near you". */
  router.get("/", async (req, res) => {
    const viewer = req.userId;
    const [rail, hidden, following, place] = await Promise.all([storyRail(viewer), hiddenSet(viewer), followingSet(viewer), placeOf(viewer)]);
    const wants = wantsFor(showSchema.catch(undefined).parse(req.query.show), place.wants);
    const city = place.city ?? "Lagos";
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(users.discoverable, ofGender(wants), sql`lower(${users.city}) = lower(${city})`, viewer ? ne(users.id, viewer) : undefined))
      .orderBy(boostedFirst, desc(sql`coalesce(lower(${users.town}) = lower(${place.town}::text), false)`), desc(followerCount), users.id)
      .limit(40);
    const people = await peopleByIds(rows.map((n) => n.id));
    res.json({
      stories: rail,
      nearby: rows
        .filter((n) => people.has(n.id) && !hidden.has(n.id))
        .map((n) => ({ person: people.get(n.id)!, distance: `In ${people.get(n.id)!.town ?? city}`, isFollowing: following.has(n.id) })),
      city,
      show: place.wants === "woman" ? "women" : place.wants === "man" ? "men" : "everyone",
    });
  });

  /** Countries and cities with someone to find, busiest first, for the Discover filter. */
  router.get("/places", async (req, res) => {
    const viewer = req.userId;
    const [hidden, place] = await Promise.all([hiddenSet(viewer), placeOf(viewer)]);
    const wants = wantsFor(showSchema.catch(undefined).parse(req.query.show), place.wants);
    const rows = await db
      .select({ country: sql<string>`${users.country}`, city: sql<string | null>`mode() within group (order by ${users.city})`, people: sql<number>`count(*)::int` })
      .from(users)
      .where(and(users.discoverable, ofGender(wants), isNotNull(users.country), viewer ? ne(users.id, viewer) : undefined, hidden.size ? notInArray(users.id, [...hidden]) : undefined))
      .groupBy(users.country, sql`lower(${users.city})`)
      .orderBy(desc(sql`count(*)`), sql`lower(${users.city})`);
    const countries = new Map<string, { code: string; people: number; cities: { name: string; people: number }[] }>();
    for (const r of rows) {
      const c = countries.get(r.country) ?? { code: r.country, people: 0, cities: [] };
      c.people += r.people;
      if (r.city) c.cities.push({ name: r.city, people: r.people });
      countries.set(r.country, c);
    }
    res.json({ countries: [...countries.values()].sort((a, b) => b.people - a.people || a.code.localeCompare(b.code)) });
  });

  /** Everyone who lets themselves be found: your town first, then your city, then the most followed. */
  router.get("/people", async (req, res) => {
    const viewer = req.userId;
    const { offset, country, city, show, online, verified } = z
      .object({
        show: showSchema,
        // Premium filters.
        online: z.enum(["1"]).optional(),
        verified: z.enum(["1"]).optional(),
        offset: z.coerce.number().int().min(0).max(100_000).default(0),
        country: countryCode.optional(),
        city: z.string().trim().min(1).max(60).optional(),
      })
      .parse(req.query);
    if ((online || verified) && !(viewer && (await isPremium(viewer)))) throw premiumRequired();
    const [hidden, place] = await Promise.all([hiddenSet(viewer), placeOf(viewer)]);
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          users.discoverable,
          ofGender(wantsFor(show, place.wants)),
          viewer ? ne(users.id, viewer) : undefined,
          hidden.size ? notInArray(users.id, [...hidden]) : undefined,
          country ? eq(users.country, country) : undefined,
          city ? sql`lower(${users.city}) = lower(${city})` : undefined,
          online ? or(users.demo, gt(users.onlineUntil, sql`now()`)) : undefined,
          verified ? eq(users.verified, true) : undefined,
        ),
      )
      .orderBy(
        boostedFirst,
        desc(sql`coalesce(lower(${users.town}) = lower(${place.town}::text) and lower(${users.city}) = lower(${place.city}::text), false)`),
        desc(sql`coalesce(lower(${users.city}) = lower(${place.city}::text), false)`),
        desc(sql`(${users.photo} is not null or ${users.avatar} is not null)`),
        desc(followerCount),
        users.id,
      )
      .limit(PEOPLE_PAGE + 1)
      .offset(offset);
    const ids = rows.slice(0, PEOPLE_PAGE).map((r) => r.id);
    const [people, following] = await Promise.all([peopleByIds(ids), followingSet(viewer, ids)]);
    res.json({
      people: ids.filter((id) => people.has(id)).map((id) => ({ person: people.get(id)!, isFollowing: following.has(id) })),
      next: rows.length > PEOPLE_PAGE ? offset + PEOPLE_PAGE : null,
    });
  });

  return router;
}
