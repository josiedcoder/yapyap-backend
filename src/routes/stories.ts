import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { follows, stories, storyViews, users } from "../db/schema.js";
import { notFound } from "../lib/errors.js";
import { ago } from "../lib/format.js";
import { parseId } from "../lib/params.js";
import { claimUpload, isVideoKey } from "../lib/uploads.js";
import { followingSet, hiddenSet, peopleByIds, type Person } from "../lib/views.js";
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

/** A stable tile height for the Discover masonry, from the id. */
function heightOf(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 200 + (h % 10) * 10;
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
    .filter((a) => people.has(a.userId) && !hidden.has(a.userId))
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

export function discoverRoutes() {
  const router = Router();

  router.get("/", async (req, res) => {
    const viewer = req.userId;
    const hidden = await hiddenSet(viewer);
    const rail = await storyRail(viewer);
    const recent = await db
      .select()
      .from(stories)
      .where(gt(stories.createdAt, sql`now() - interval '14 days'`))
      .orderBy(desc(stories.createdAt))
      .limit(40);
    const following = await followingSet(viewer);
    const [me] = viewer ? await db.select({ city: users.city }).from(users).where(eq(users.id, viewer)) : [];
    const city = me?.city || "Lagos";
    // People to follow: not followed yet, most followed first.
    const suggestions = await db
      .select({ id: users.id })
      .from(users)
      .where(viewer ? ne(users.id, viewer) : undefined)
      .orderBy(desc(sql`(${users.baseFollowers} + (select count(*) from ${follows} where ${follows.followeeId} = ${users.id}))`))
      .limit(30);
    const suggested = suggestions.map((s) => s.id).filter((id) => !following.has(id) && !hidden.has(id));
    const nearbyRows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(sql`lower(${users.city}) = lower(${city})`, viewer ? ne(users.id, viewer) : undefined))
      .limit(20);
    const people = await peopleByIds([...recent.map((s) => s.userId), ...suggested, ...nearbyRows.map((n) => n.id)]);
    // Who among the people you follow also follows each suggestion.
    const followedBy = new Map<string, string>();
    if (viewer && following.size && suggested.length) {
      const rows = await db
        .select({ followee: follows.followeeId, follower: follows.followerId })
        .from(follows)
        .where(and(inArray(follows.followeeId, suggested), inArray(follows.followerId, [...following])));
      const names = await peopleByIds(rows.map((r) => r.follower));
      for (const id of suggested) {
        const mutual = rows.filter((r) => r.followee === id).map((r) => names.get(r.follower)?.name).filter(Boolean);
        if (mutual.length) followedBy.set(id, `Followed by ${mutual[0]}${mutual.length > 1 ? ` and ${mutual.length - 1} other${mutual.length > 2 ? "s" : ""}` : ""}`);
      }
    }
    type Item =
      | { kind: "story"; id: string; storyId: string; title: string; by: Person; image: string | null; video: string | null; height: number; isNew: boolean }
      | { kind: "profile"; id: string; person: Person; followedBy: string };
    const items: Item[] = [];
    const storyItems = recent.filter((s) => people.has(s.userId) && !hidden.has(s.userId));
    const profileItems = suggested.filter((id) => people.has(id)).slice(0, 8);
    let p = 0;
    storyItems.forEach((s, i) => {
      const f = frameOf(s);
      items.push({
        kind: "story",
        id: s.id,
        storyId: s.userId,
        title: s.caption ?? people.get(s.userId)!.name,
        by: people.get(s.userId)!,
        image: f.image,
        video: f.video,
        height: heightOf(s.id),
        isNew: s.createdAt.getTime() > Date.now() - 6 * 3600000,
      });
      if (i % 3 === 2 && p < profileItems.length) {
        const id = profileItems[p++]!;
        const person = people.get(id)!;
        items.push({ kind: "profile", id: `p-${id}`, person, followedBy: followedBy.get(id) ?? `${person.followers} followers${person.city ? ` · ${person.city}` : ""}` });
      }
    });
    res.json({
      stories: rail,
      forYou: items,
      nearby: nearbyRows
        .filter((n) => people.has(n.id) && !hidden.has(n.id))
        .map((n) => ({ person: people.get(n.id)!, distance: `In ${people.get(n.id)!.city ?? city}`, isFollowing: following.has(n.id) })),
      city,
    });
  });

  return router;
}
