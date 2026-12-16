import { and, desc, eq, gt, inArray, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { houseMembers, housePosts, houses, lives, pollVotes, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { clockTime, compact } from "../lib/format.js";
import { notify } from "../lib/notify.js";
import { claimUpload } from "../lib/uploads.js";
import { hiddenSet, peopleByIds } from "../lib/views.js";
import { liveViews } from "./lives.js";
import { announceWallet, earnStars, spendCoins } from "../lib/wallet.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { publish, rooms } from "../realtime/publish.js";
import { mediaUrl } from "../storage.js";

type HouseRow = typeof houses.$inferSelect;
type PostRow = typeof housePosts.$inferSelect;

const activeMember = sql`(${houseMembers.until} is null or ${houseMembers.until} > now())`;

async function houseOr404(idOrSlug: string) {
  const [house] = await db
    .select()
    .from(houses)
    .where(or(eq(houses.slug, idOrSlug), sql`${houses.id}::text = ${idOrSlug}`));
  if (!house) throw notFound("house");
  return house;
}

async function membership(houseId: string, userId?: string) {
  if (!userId) return null;
  const [m] = await db
    .select()
    .from(houseMembers)
    .where(and(eq(houseMembers.houseId, houseId), eq(houseMembers.userId, userId)));
  if (!m) return null;
  if (m.status === "member" && m.until && m.until < new Date()) return { ...m, status: "expired" as const };
  return m;
}

export async function houseViews(rows: HouseRow[], viewer?: string) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const counts = await db
    .select({
      houseId: houseMembers.houseId,
      n: sql<number>`count(*)::int`,
      online: sql<number>`count(*) filter (where u.demo or u.online_until > now())::int`,
      faces: sql<string[]>`(array_agg(${houseMembers.userId} order by ${houseMembers.createdAt}))[1:4]`,
    })
    .from(houseMembers)
    .innerJoin(sql`users u`, sql`u.id = ${houseMembers.userId}`)
    .where(and(inArray(houseMembers.houseId, ids), eq(houseMembers.status, "member"), activeMember))
    .groupBy(houseMembers.houseId);
  const mine = viewer
    ? await db.select().from(houseMembers).where(and(eq(houseMembers.userId, viewer), inArray(houseMembers.houseId, ids)))
    : [];
  const last = await db
    .selectDistinctOn([housePosts.houseId], { houseId: housePosts.houseId, post: housePosts })
    .from(housePosts)
    .where(inArray(housePosts.houseId, ids))
    .orderBy(housePosts.houseId, desc(housePosts.createdAt));
  const unread = viewer
    ? await db
        .select({ houseId: housePosts.houseId, n: sql<number>`count(*)::int` })
        .from(housePosts)
        .innerJoin(houseMembers, and(eq(houseMembers.houseId, housePosts.houseId), eq(houseMembers.userId, viewer)))
        .where(and(inArray(housePosts.houseId, ids), gt(housePosts.createdAt, houseMembers.lastReadAt), sql`${housePosts.userId} is distinct from ${viewer}`))
        .groupBy(housePosts.houseId)
    : [];
  const liveRows = await db
    .select({ id: lives.id, houseId: lives.houseId })
    .from(lives)
    .where(and(inArray(lives.houseId, ids), eq(lives.status, "live")));
  const people = await peopleByIds([...rows.map((r) => r.hostId), ...counts.flatMap((c) => c.faces), ...last.map((l) => l.post.userId ?? "")]);
  return rows
    .filter((r) => people.has(r.hostId))
    .map((r) => {
      const c = counts.find((x) => x.houseId === r.id);
      const m = mine.find((x) => x.houseId === r.id);
      const l = last.find((x) => x.houseId === r.id)?.post;
      const author = l?.userId ? people.get(l.userId) : null;
      const joined = m?.status === "member" && (!m.until || m.until > new Date());
      const lastText = !l
        ? undefined
        : l.kind === "poll"
          ? `Poll: ${l.question}`
          : l.kind === "photo"
            ? `${author?.name ?? "Someone"}: sent a photo`
            : l.kind === "system"
              ? l.text ?? undefined
              : `${author?.name ?? "Someone"}: ${l.text}`;
      return {
        id: r.slug,
        uuid: r.id,
        name: r.name,
        cover: mediaUrl(r.cover),
        about: r.about,
        access: r.access,
        hidden: r.hidden,
        coins: r.coins,
        members: compact(r.baseMembers + (c?.n ?? 0)),
        memberCount: r.baseMembers + (c?.n ?? 0),
        faces: (c?.faces ?? []).map((id) => people.get(id)).filter(Boolean),
        host: people.get(r.hostId)!,
        online: c?.online ?? 0,
        joined,
        requested: m?.status === "requested",
        /** A no from the host counts for a week; after that you can ask again. */
        declined: declinedRecently(m),
        /** When you asked, or when they said no. */
        requestedAt: m?.status === "requested" || declinedRecently(m) ? m!.createdAt.toISOString() : null,
        expired: m?.status === "member" && !!m.until && m.until < new Date(),
        until: m?.until?.toISOString() ?? null,
        unread: joined ? (unread.find((u) => u.houseId === r.id)?.n ?? 0) : 0,
        last: lastText,
        tags: r.tags,
        isHost: viewer === r.hostId,
        liveId: liveRows.find((x) => x.houseId === r.id)?.id ?? null,
      };
    });
}

/** How long a host's no stands before the person can ask again. */
const DECLINE_DAYS = 7;

function declinedRecently(m: { status: string; createdAt: Date } | null | undefined) {
  return m?.status === "declined" && m.createdAt > new Date(Date.now() - DECLINE_DAYS * 86400000);
}

/** Home shows at least this many houses: live ones, topped up with popular ones. */
const HOME_HOUSES = 8;

/** Hidden houses show in lists and search only for their host and members. */
export function listable(h: { hidden: boolean; joined: boolean; isHost: boolean; requested?: boolean; declined?: boolean }) {
  return !h.hidden || h.joined || h.isHost || !!h.requested || !!h.declined;
}

async function postViews(rows: PostRow[], viewer?: string) {
  const people = await peopleByIds(rows.map((r) => r.userId ?? ""));
  const pollIds = rows.filter((r) => r.kind === "poll").map((r) => r.id);
  const votes = pollIds.length
    ? await db
        .select({ postId: pollVotes.postId, option: pollVotes.option, n: sql<number>`count(*)::int` })
        .from(pollVotes)
        .where(inArray(pollVotes.postId, pollIds))
        .groupBy(pollVotes.postId, pollVotes.option)
    : [];
  const myVotes =
    viewer && pollIds.length
      ? await db.select().from(pollVotes).where(and(eq(pollVotes.userId, viewer), inArray(pollVotes.postId, pollIds)))
      : [];
  return rows.map((r) => {
    const base = { id: r.id, kind: r.kind, time: clockTime(r.createdAt), at: r.createdAt.toISOString() };
    const by = r.userId ? (people.get(r.userId) ?? null) : null;
    if (r.kind === "system") return { ...base, text: r.text ?? "" };
    if (r.kind === "poll") {
      const days = r.closesAt ? Math.ceil((r.closesAt.getTime() - Date.now()) / 86400000) : null;
      return {
        ...base,
        by,
        question: r.question ?? "",
        options: (r.options ?? []).map((label, i) => ({ label, votes: votes.find((v) => v.postId === r.id && v.option === i)?.n ?? 0 })),
        myVote: myVotes.find((v) => v.postId === r.id)?.option ?? null,
        closes: days === null ? "Open" : days <= 0 ? "Closed" : days === 1 ? "Closes tomorrow" : `Closes in ${days} days`,
        closed: !!r.closesAt && r.closesAt < new Date(),
      };
    }
    return { ...base, by, text: r.text, image: mediaUrl(r.image), mine: !!viewer && r.userId === viewer };
  });
}

export function houseRoutes() {
  const router = Router();

  router.get("/", async (req, res) => {
    const viewer = req.userId;
    const top = await db.select().from(houses).orderBy(desc(houses.baseMembers)).limit(100);
    // Your own houses and requests always come back, even outside the top 100.
    const yours = viewer
      ? await db
          .select()
          .from(houses)
          .where(or(eq(houses.hostId, viewer), sql`${houses.id} in (select house_id from house_members where user_id = ${viewer})`))
      : [];
    const rows = [...top, ...yours.filter((y) => !top.some((t) => t.id === y.id))];
    const views = (await houseViews(rows, viewer)).filter(listable);
    res.json({
      mine: views.filter((h) => h.joined || h.isHost).sort((a, b) => b.unread - a.unread),
      requests: views.filter((h) => h.requested || h.declined).sort((a, b) => Number(b.requested) - Number(a.requested)),
      discover: views.filter((h) => !h.joined && !h.isHost && !h.requested && !h.declined),
    });
  });

  /**
   * Houses on Home: houses live right now (yours first, then by viewers), then popular houses
   * you're not in yet, so the list is never short when few houses are live.
   */
  router.get("/home", async (req, res) => {
    const viewer = req.userId;
    const liveRows = await db
      .select()
      .from(lives)
      .where(and(eq(lives.status, "live"), isNotNull(lives.houseId)))
      .orderBy(desc(lives.viewers), desc(lives.startedAt))
      .limit(60);
    const liveHouseIds = [...new Set(liveRows.map((l) => l.houseId!))];
    const liveHouses = liveHouseIds.length ? await db.select().from(houses).where(inArray(houses.id, liveHouseIds)) : [];
    const views = (await houseViews(liveHouses, viewer)).filter(listable);
    const blocked = await hiddenSet(viewer);
    const seen = new Set<string>();
    const live = (await liveViews(liveRows, viewer))
      .filter((l) => !blocked.has(l.host.id))
      .flatMap((l) => {
        const house = views.find((h) => h.id === l.house?.id);
        if (!house || seen.has(house.id)) return [];
        seen.add(house.id);
        return [{ live: l, house }];
      })
      .sort((a, b) => Number(b.house.joined || b.house.isHost) - Number(a.house.joined || a.house.isHost) || b.live.viewerCount - a.live.viewerCount);

    const want = Math.max(0, HOME_HOUSES - live.length);
    let popular: Awaited<ReturnType<typeof houseViews>> = [];
    if (want) {
      const rows = await db
        .select()
        .from(houses)
        .where(liveHouseIds.length ? notInArray(houses.id, liveHouseIds) : undefined)
        .orderBy(desc(houses.baseMembers))
        .limit(60);
      popular = (await houseViews(rows, viewer))
        .filter((h) => !h.hidden && !h.joined && !h.isHost)
        .sort((a, b) => b.memberCount - a.memberCount || b.online - a.online)
        .slice(0, want);
    }
    res.json({ live, popular });
  });

  router.get("/:id", async (req, res) => {
    const house = await houseOr404(req.params.id);
    const [view] = await houseViews([house], req.userId);
    if (!view) throw notFound("house");
    const requests =
      req.userId === house.hostId
        ? await db
            .select({ userId: houseMembers.userId })
            .from(houseMembers)
            .where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.status, "requested")))
        : [];
    const reqPeople = await peopleByIds(requests.map((r) => r.userId));
    res.json({ ...view, requests: requests.map((r) => reqPeople.get(r.userId)).filter(Boolean) });
  });

  router.post("/", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const body = z
      .object({
        name: z.string().trim().min(3).max(40),
        about: z.string().trim().max(500).default(""),
        access: z.enum(["free", "private", "paid"]).default("free"),
        coins: z.number().int().min(10).max(100000).nullish(),
        tags: z.array(z.string().trim().min(1).max(20)).max(5).default([]),
        cover: z.string().nullish(),
        hidden: z.boolean().default(false),
      })
      .parse(req.body);
    if (body.access === "paid" && !body.coins) throw new HttpError(400, "price", "Set a monthly price in coins");
    const cover = await claimUpload(me, body.cover, ["house"]);
    const slugBase = body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "house";
    let slug = slugBase;
    for (let i = 2; (await db.select({ id: houses.id }).from(houses).where(eq(houses.slug, slug))).length; i++) slug = `${slugBase}-${i}`;
    const [house] = await db
      .insert(houses)
      .values({ hostId: me, name: body.name, about: body.about, access: body.access, coins: body.access === "paid" ? body.coins! : null, tags: body.tags, cover, slug, hidden: body.hidden })
      .returning();
    await db.insert(houseMembers).values({ houseId: house!.id, userId: me });
    const [me_] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
    await db.insert(housePosts).values({ houseId: house!.id, kind: "system", text: `Welcome to ${house!.name}. Be kind, no spam, no selling without asking ${me_?.name ?? "the host"}.` });
    const [view] = await houseViews([house!], me);
    res.status(201).json(view);
  });

  /** The host's settings: for now, whether the house is hidden from people outside it. */
  router.patch("/:id", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    if (house.hostId !== me) throw new HttpError(403, "not_host", "Only the host can change this");
    const body = z.object({ hidden: z.boolean().optional() }).parse(req.body);
    const [updated] = await db.update(houses).set(body).where(eq(houses.id, house.id)).returning();
    const [view] = await houseViews([updated!], me);
    res.json(view);
  });

  /** Joins: free at once, private by request, paid for 30 days of coins (the host earns Stars). */
  router.post("/:id/join", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const m = await membership(house.id, me);
    if (m?.status === "member") return void res.json({ status: "member" });
    if (house.access === "private") {
      if (m?.status === "requested") return void res.json({ status: "requested" });
      if (declinedRecently(m)) {
        throw new HttpError(409, "declined_recently", `${house.name} said no to your request. You can ask again a week after.`);
      }
      await db
        .insert(houseMembers)
        .values({ houseId: house.id, userId: me, status: "requested" })
        .onConflictDoUpdate({ target: [houseMembers.houseId, houseMembers.userId], set: { status: "requested", createdAt: new Date() } });
      await notify({ userId: house.hostId, actorId: me, kind: "house", text: `asked to join ${house.name}`, target: { house: house.slug } }, { title: "🏠 Someone wants in" });
      return void res.json({ status: "requested" });
    }
    let coinsLeft: number | null = null;
    await db.transaction(async (tx) => {
      let until: Date | null = null;
      if (house.access === "paid" && house.hostId !== me) {
        coinsLeft = await spendCoins(tx, me, house.coins ?? 0, "house", `${house.name} membership`);
        await earnStars(tx, house.hostId, house.coins ?? 0, "house", `New member · ${house.name}`);
        until = new Date(Date.now() + 30 * 86400000);
      }
      await tx
        .insert(houseMembers)
        .values({ houseId: house.id, userId: me, status: "member", until })
        .onConflictDoUpdate({ target: [houseMembers.houseId, houseMembers.userId], set: { status: "member", until } });
    });
    if (coinsLeft !== null) {
      announceWallet(me, { coins: coinsLeft });
      const [member] = await db.select({ name: users.name }).from(users).where(eq(users.id, me));
      await notify(
        { userId: house.hostId, actorId: me, kind: "house", text: `joined ${house.name}`, target: { house: house.slug } },
        { title: `💰 New member in ${house.name}`, body: `${member?.name ?? "Someone"} joined · +${(house.coins ?? 0).toLocaleString("en")} Gold` },
      );
    }
    res.json({ status: "member" });
  });

  router.delete("/:id/join", requireAuth, async (req, res) => {
    const house = await houseOr404(req.params.id);
    if (house.hostId === currentUserId(req)) throw new HttpError(400, "host", "Hosts can't leave their own house");
    // A recent no stays on record, so withdrawing can't be used to skip the week's wait.
    await db
      .delete(houseMembers)
      .where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, currentUserId(req)), ne(houseMembers.status, "declined")));
    res.json({ status: null });
  });

  router.post("/:id/requests/:userId/:decision", requireAuth, async (req, res) => {
    const house = await houseOr404(req.params.id);
    if (house.hostId !== currentUserId(req)) throw new HttpError(403, "not_host", "Only the host can do this");
    const where = and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, String(req.params.userId)), eq(houseMembers.status, "requested"));
    if (req.params.decision === "accept") {
      await db.update(houseMembers).set({ status: "member" }).where(where);
      await notify({ userId: String(req.params.userId), actorId: house.hostId, kind: "house", text: `let you into ${house.name}`, target: { house: house.slug } }, { title: `🏠 You're in ${house.name}` });
    } else {
      // Kept as "declined" so they can see the answer instead of waiting forever.
      await db.update(houseMembers).set({ status: "declined", createdAt: new Date() }).where(where);
      await notify({ userId: String(req.params.userId), actorId: house.hostId, kind: "house", text: `didn't accept your request to join ${house.name}`, target: { house: house.slug } }, false);
    }
    res.json({ ok: true });
  });

  router.get("/:id/posts", async (req, res) => {
    const house = await houseOr404(req.params.id);
    const m = await membership(house.id, req.userId);
    const canRead = house.access === "free" || m?.status === "member" || req.userId === house.hostId;
    if (!canRead) return void res.json({ posts: [], locked: true });
    const rows = await db.select().from(housePosts).where(eq(housePosts.houseId, house.id)).orderBy(desc(housePosts.createdAt)).limit(100);
    if (m?.status === "member") {
      await db.update(houseMembers).set({ lastReadAt: sql`now()` }).where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, req.userId!)));
    }
    res.json({ posts: await postViews(rows.reverse(), req.userId), locked: false });
  });

  router.post("/:id/posts", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const m = await membership(house.id, me);
    if (m?.status !== "member" && house.hostId !== me) throw new HttpError(403, "not_member", "Join the house to post");
    const body = z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("text"), text: z.string().trim().min(1).max(1000) }),
        z.object({ kind: z.literal("photo"), image: z.string(), text: z.string().trim().max(500).nullish() }),
        z.object({
          kind: z.literal("poll"),
          question: z.string().trim().min(3).max(140),
          options: z.array(z.string().trim().min(1).max(60)).min(2).max(5),
          days: z.number().int().min(1).max(14).default(2),
        }),
      ])
      .parse(req.body);
    const values: typeof housePosts.$inferInsert = { houseId: house.id, userId: me, kind: body.kind };
    if (body.kind === "text") values.text = body.text;
    if (body.kind === "photo") {
      values.image = await claimUpload(me, body.image, ["chat", "house"]);
      values.text = body.text ?? null;
    }
    if (body.kind === "poll") {
      values.question = body.question;
      values.options = body.options;
      values.closesAt = new Date(Date.now() + body.days * 86400000);
    }
    const [post] = await db.insert(housePosts).values(values).returning();
    const [view] = await postViews([post!], me);
    publish(rooms.house(house.id), "house:post", { houseId: house.slug, post: { ...view, mine: false } });
    res.status(201).json(view);
  });

  router.post("/:id/posts/:postId/vote", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const { option } = z.object({ option: z.number().int().min(0).max(4) }).parse(req.body);
    const [post] = await db
      .select()
      .from(housePosts)
      .where(and(eq(housePosts.id, String(req.params.postId)), eq(housePosts.houseId, house.id), eq(housePosts.kind, "poll")));
    if (!post) throw notFound("poll");
    if (post.closesAt && post.closesAt < new Date()) throw new HttpError(400, "closed", "This poll has closed");
    if (option >= (post.options ?? []).length) throw new HttpError(400, "bad_option", "That option doesn't exist");
    await db
      .insert(pollVotes)
      .values({ postId: post.id, userId: me, option })
      .onConflictDoUpdate({ target: [pollVotes.postId, pollVotes.userId], set: { option } });
    const [view] = await postViews([post], me);
    publish(rooms.house(house.id), "house:poll", { houseId: house.slug, postId: post.id, options: (view as { options: unknown }).options });
    res.json(view);
  });

  return router;
}
