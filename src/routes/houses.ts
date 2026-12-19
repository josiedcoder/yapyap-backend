import { and, desc, eq, gt, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { houseMembers, housePostLikes, housePosts, houses, lives, pollVotes, users } from "../db/schema.js";
import { HttpError, notFound } from "../lib/errors.js";
import { clockTime, compact } from "../lib/format.js";
import { parseId } from "../lib/params.js";
import { notify } from "../lib/notify.js";
import { sendPush } from "../lib/push.js";
import { logger } from "../logger.js";
import { claimUpload } from "../lib/uploads.js";
import { followingSet, hiddenSet, isSample, peopleByIds, SAMPLE_NO_COINS } from "../lib/views.js";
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
  // Independent lookups go out together: each is a trip to the database.
  const [counts, mine, last, unread, liveRows] = await Promise.all([
    db
      .select({
        houseId: houseMembers.houseId,
        n: sql<number>`count(*)::int`,
        online: sql<number>`count(*) filter (where u.demo or u.online_until > now())::int`,
        faces: sql<string[]>`(array_agg(${houseMembers.userId} order by ${houseMembers.createdAt}))[1:4]`,
      })
      .from(houseMembers)
      .innerJoin(sql`users u`, sql`u.id = ${houseMembers.userId}`)
      .where(and(inArray(houseMembers.houseId, ids), eq(houseMembers.status, "member"), activeMember))
      .groupBy(houseMembers.houseId),
    viewer ? db.select().from(houseMembers).where(and(eq(houseMembers.userId, viewer), inArray(houseMembers.houseId, ids))) : Promise.resolve([]),
    db
      .selectDistinctOn([housePosts.houseId], { houseId: housePosts.houseId, post: housePosts })
      .from(housePosts)
      .where(inArray(housePosts.houseId, ids))
      .orderBy(housePosts.houseId, desc(housePosts.createdAt)),
    viewer
      ? db
          .select({ houseId: housePosts.houseId, n: sql<number>`count(*)::int` })
          .from(housePosts)
          .innerJoin(houseMembers, and(eq(houseMembers.houseId, housePosts.houseId), eq(houseMembers.userId, viewer)))
          // House notices (the welcome, who joined) aren't messages anyone needs to read.
          .where(and(inArray(housePosts.houseId, ids), gt(housePosts.createdAt, houseMembers.lastReadAt), sql`${housePosts.userId} is distinct from ${viewer}`, ne(housePosts.kind, "system")))
          .groupBy(housePosts.houseId)
      : Promise.resolve([]),
    db
      .select({ id: lives.id, houseId: lives.houseId })
      .from(lives)
      .where(and(inArray(lives.houseId, ids), eq(lives.status, "live"))),
  ]);
  // The last two messages of each house you're in, read or not, shown on its card in Houses.
  const memberIds = mine.filter((m) => m.status === "member").map((m) => m.houseId);
  const ranked = db
    .select({
      houseId: housePosts.houseId,
      userId: housePosts.userId,
      kind: housePosts.kind,
      text: housePosts.text,
      question: housePosts.question,
      at: housePosts.createdAt,
      unread: sql<boolean>`${housePosts.createdAt} > ${houseMembers.lastReadAt} and ${housePosts.userId} is distinct from ${viewer}`.as("unread"),
      rn: sql<number>`row_number() over (partition by ${housePosts.houseId} order by ${housePosts.createdAt} desc)`.as("rn"),
    })
    .from(housePosts)
    .innerJoin(houseMembers, and(eq(houseMembers.houseId, housePosts.houseId), eq(houseMembers.userId, viewer ?? "")))
    .where(and(inArray(housePosts.houseId, memberIds.length ? memberIds : [""]), isNotNull(housePosts.userId), ne(housePosts.kind, "system")))
    .as("ranked");
  const [previews, known] = await Promise.all([
    viewer && memberIds.length ? db.select().from(ranked).where(sql`${ranked.rn} <= 2`) : Promise.resolve([]),
    peopleByIds([...rows.map((r) => r.hostId), ...counts.flatMap((c) => c.faces), ...last.map((l) => l.post.userId ?? "")]),
  ]);
  // Authors of the card previews not met above: one more lookup, only when there are any.
  const missing = previews.map((p) => p.userId ?? "").filter((u) => u && !known.has(u));
  const people = missing.length ? new Map([...known, ...(await peopleByIds(missing))]) : known;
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
        /** When the host made it: the date on its welcome message until people start talking. */
        createdAt: r.createdAt.toISOString(),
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
        /** Members who muted it get no pushes, and it stays out of the Houses tab's count. */
        muted: joined && !!m?.muted,
        last: lastText,
        lastAt: l?.createdAt.toISOString() ?? null,
        lastBy: l?.kind !== "system" && author ? author : null,
        /** The last two messages, oldest first; `unread` marks the ones you haven't seen. Houses you're in only. */
        recent: previews
          .filter((p) => p.houseId === r.id && p.userId && people.has(p.userId))
          .sort((a, b) => a.at.getTime() - b.at.getTime())
          .map((p) => ({
            by: people.get(p.userId!)!,
            text: p.kind === "poll" ? `📊 Poll: ${p.question}` : p.kind === "photo" ? `📷 Photo${p.text ? `: ${p.text}` : ""}` : (p.text ?? ""),
            at: p.at.toISOString(),
            unread: !!p.unread,
            mine: p.userId === viewer,
          })),
        tags: r.tags,
        isHost: viewer === r.hostId,
        liveId: liveRows.find((x) => x.houseId === r.id)?.id ?? null,
      };
    });
}

/** Unread house messages across your houses, for the Houses tab's badge. Muted houses don't count. */
export async function unreadHouseMessages(userId: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(housePosts)
    .innerJoin(houseMembers, and(eq(houseMembers.houseId, housePosts.houseId), eq(houseMembers.userId, userId)))
    .where(
      and(
        eq(houseMembers.status, "member"),
        eq(houseMembers.muted, false),
        activeMember,
        gt(housePosts.createdAt, houseMembers.lastReadAt),
        sql`${housePosts.userId} is distinct from ${userId}`,
        ne(housePosts.kind, "system"),
      ),
    );
  return row?.n ?? 0;
}

/** Someone reading the chat right now (it marks itself read as messages arrive) gets no push. */
const READING_SECONDS = 45;
/** While a house stays unread, at most one push per this many minutes. */
const NOTIFY_EVERY_MINUTES = 10;

/**
 * Tells a house's members about a new post: their open apps refresh the unread counts, and their
 * phones get a push, one per house until they've read it (or one per 10 minutes while it waits).
 * Muted members and anyone reading the chat right now get no push. Never throws.
 */
async function tellMembers(house: HouseRow, post: PostRow, authorName: string, skip: string[] = []) {
  try {
    const members = await db
      .select({ id: houseMembers.userId, muted: houseMembers.muted, lastReadAt: houseMembers.lastReadAt, notifiedAt: houseMembers.notifiedAt })
      .from(houseMembers)
      .where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.status, "member"), activeMember, ne(houseMembers.userId, post.userId ?? house.hostId)));
    if (!members.length) return;
    publish(
      members.map((m) => rooms.user(m.id)),
      "house:unread",
      { houseId: house.slug },
    );
    const now = Date.now();
    const due = members
      .filter((m) => !m.muted && !skip.includes(m.id) && m.lastReadAt.getTime() < now - READING_SECONDS * 1000)
      .filter((m) => !m.notifiedAt || m.notifiedAt <= m.lastReadAt || m.notifiedAt.getTime() < now - NOTIFY_EVERY_MINUTES * 60000)
      .map((m) => m.id);
    // Polls also go in the bell, so a vote isn't missed when the push was held back.
    if (post.kind === "poll") {
      await notify(
        members.map((m) => ({ userId: m.id, actorId: post.userId, kind: "house" as const, text: `started a poll in ${house.name}: ${post.question}`, target: { house: house.slug } })),
        false,
      );
    }
    if (!due.length) return;
    await db
      .update(houseMembers)
      .set({ notifiedAt: new Date() })
      .where(and(eq(houseMembers.houseId, house.id), inArray(houseMembers.userId, due)));
    const body =
      post.kind === "poll"
        ? `📊 ${authorName} started a poll: ${post.question}`
        : post.kind === "photo"
          ? `📷 ${authorName} sent a photo${post.text ? `: ${post.text}` : ""}`
          : `${authorName}: ${post.text ?? ""}`;
    await sendPush(due, {
      title: `🏠 ${house.name}`,
      body: body.slice(0, 180),
      category: "houses",
      target: { house: house.slug },
      from: post.userId,
      group: `house-${house.slug}`,
    });
  } catch (err) {
    logger.warn({ err, house: house.slug }, "couldn't tell house members about a post");
  }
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

/** A short line for a message: what a reply quotes and what a notification says. */
function snippet(p: Pick<PostRow, "kind" | "text" | "question">) {
  const t = p.kind === "poll" ? `📊 ${p.question ?? ""}` : p.kind === "photo" ? `📷 ${p.text || "Photo"}` : p.kind === "voice" ? "🎤 Voice note" : (p.text ?? "");
  return t.length > 90 ? `${t.slice(0, 89)}…` : t;
}

async function postViews(rows: PostRow[], viewer?: string) {
  const ids = rows.map((r) => r.id);
  const replyIds = [...new Set(rows.map((r) => r.replyTo).filter((x): x is string => !!x))];
  const quoted = replyIds.length ? await db.select().from(housePosts).where(inArray(housePosts.id, replyIds)) : [];
  const people = await peopleByIds([...rows.map((r) => r.userId ?? ""), ...quoted.map((q) => q.userId ?? "")]);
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
  const likes = ids.length
    ? await db
        .select({ postId: housePostLikes.postId, n: sql<number>`count(*)::int`, mine: sql<boolean>`bool_or(${housePostLikes.userId} = ${viewer ?? null})` })
        .from(housePostLikes)
        .where(inArray(housePostLikes.postId, ids))
        .groupBy(housePostLikes.postId)
    : [];
  return rows.map((r) => {
    const base = { id: r.id, kind: r.kind, time: clockTime(r.createdAt), at: r.createdAt.toISOString() };
    const by = r.userId ? (people.get(r.userId) ?? null) : null;
    if (r.kind === "system") return { ...base, text: r.text ?? "" };
    const l = likes.find((x) => x.postId === r.id);
    const q = r.replyTo ? quoted.find((x) => x.id === r.replyTo) : undefined;
    const social = {
      by,
      mine: !!viewer && r.userId === viewer,
      likes: l?.n ?? 0,
      liked: !!l?.mine,
      replyTo: q ? { id: q.id, by: q.userId ? (people.get(q.userId) ?? null) : null, text: snippet(q) } : null,
    };
    if (r.kind === "poll") {
      const days = r.closesAt ? Math.ceil((r.closesAt.getTime() - Date.now()) / 86400000) : null;
      return {
        ...base,
        ...social,
        question: r.question ?? "",
        options: (r.options ?? []).map((label, i) => ({ label, votes: votes.find((v) => v.postId === r.id && v.option === i)?.n ?? 0 })),
        myVote: myVotes.find((v) => v.postId === r.id)?.option ?? null,
        closes: days === null ? "Open" : days <= 0 ? "Closed" : days === 1 ? "Closes tomorrow" : `Closes in ${days} days`,
        closed: !!r.closesAt && r.closesAt < new Date(),
      };
    }
    if (r.kind === "voice") return { ...base, ...social, audio: mediaUrl(r.audio), seconds: r.seconds ?? 0 };
    return { ...base, ...social, text: r.text, image: mediaUrl(r.image) };
  });
}

/** Members (and the host) can take part; on a free house anyone can read. */
async function canReadHouse(house: HouseRow, userId?: string) {
  if (house.access === "free" || userId === house.hostId) return true;
  const m = await membership(house.id, userId);
  return m?.status === "member";
}

async function postIn(house: HouseRow, postId: string) {
  const [post] = await db.select().from(housePosts).where(and(eq(housePosts.id, postId), eq(housePosts.houseId, house.id)));
  if (!post) throw notFound("message");
  return post;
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
      // Like an inbox: live houses first, then the latest message.
      mine: views
        .filter((h) => h.joined || h.isHost)
        .sort((a, b) => Number(!!b.liveId) - Number(!!a.liveId) || (b.lastAt ?? "").localeCompare(a.lastAt ?? "")),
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
    const liveInHouse = and(eq(lives.status, "live"), isNotNull(lives.houseId));
    // First round, together: lives in houses, those houses, who you can't see, and popular
    // houses (in case the live ones don't fill the page).
    const [liveRows, liveHouses, blocked, popularRows] = await Promise.all([
      db.select().from(lives).where(liveInHouse).orderBy(desc(lives.viewers), desc(lives.startedAt)).limit(60),
      db.select().from(houses).where(inArray(houses.id, db.select({ id: sql<string>`${lives.houseId}` }).from(lives).where(liveInHouse))),
      hiddenSet(viewer),
      db.select().from(houses).orderBy(desc(houses.baseMembers)).limit(80),
    ]);
    const liveHouseIds = new Set(liveRows.map((l) => l.houseId!));
    const others = popularRows.filter((h) => !liveHouseIds.has(h.id)).slice(0, 60);
    const [views, liveList, popularViews] = await Promise.all([
      houseViews(liveHouses.filter((h) => liveHouseIds.has(h.id)), viewer).then((v) => v.filter(listable)),
      liveViews(liveRows, viewer),
      liveHouseIds.size < HOME_HOUSES ? houseViews(others, viewer) : Promise.resolve([]),
    ]);
    const seen = new Set<string>();
    const live = liveList
      .filter((l) => !blocked.has(l.host.id))
      .flatMap((l) => {
        const house = views.find((h) => h.id === l.house?.id);
        if (!house || seen.has(house.id)) return [];
        seen.add(house.id);
        return [{ live: l, house }];
      })
      .sort((a, b) => Number(b.house.joined || b.house.isHost) - Number(a.house.joined || a.house.isHost) || b.live.viewerCount - a.live.viewerCount);

    const want = Math.max(0, HOME_HOUSES - live.length);
    // Rare: enough houses were live, but some can't be shown. Fill up after all.
    const pool = want && !popularViews.length && others.length ? await houseViews(others, viewer) : popularViews;
    const popular = pool
      .filter((h) => !h.hidden && !h.joined && !h.isHost)
      .sort((a, b) => b.memberCount - a.memberCount || b.online - a.online)
      .slice(0, want);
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
    if (house.access === "paid" && house.hostId !== me && (await isSample(house.hostId))) throw new HttpError(403, "sample", SAMPLE_NO_COINS);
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
    const blocked = await hiddenSet(req.userId);
    const rows = (await db.select().from(housePosts).where(eq(housePosts.houseId, house.id)).orderBy(desc(housePosts.createdAt)).limit(100)).filter(
      (p) => !p.userId || !blocked.has(p.userId),
    );
    // Where you'd read up to before opening it: the app draws a "New messages" line there.
    const readUpTo = m?.status === "member" ? m.lastReadAt.toISOString() : null;
    if (m?.status === "member") {
      await db.update(houseMembers).set({ lastReadAt: sql`now()` }).where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, req.userId!)));
    }
    res.json({ posts: await postViews(rows.reverse(), req.userId), locked: false, readUpTo });
  });

  /** The chat is open and new messages came in: they're read. */
  router.post("/:id/read", requireAuth, async (req, res) => {
    const house = await houseOr404(req.params.id);
    await db
      .update(houseMembers)
      .set({ lastReadAt: sql`now()` })
      .where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, currentUserId(req)), eq(houseMembers.status, "member")));
    res.json({ ok: true });
  });

  /** Mutes or unmutes a house's new-message pushes for yourself. */
  router.post("/:id/mute", requireAuth, async (req, res) => {
    const house = await houseOr404(req.params.id);
    const { muted } = z.object({ muted: z.boolean() }).parse(req.body);
    const [row] = await db
      .update(houseMembers)
      .set({ muted })
      .where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, currentUserId(req)), eq(houseMembers.status, "member")))
      .returning({ muted: houseMembers.muted });
    if (!row) throw new HttpError(403, "not_member", "Join the house first");
    res.json({ muted: row.muted });
  });

  router.post("/:id/posts", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const m = await membership(house.id, me);
    if (m?.status !== "member" && house.hostId !== me) throw new HttpError(403, "not_member", "Join the house to post");
    const replyTo = z.string().uuid().nullish().parse(req.body?.replyTo);
    const body = z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("text"), text: z.string().trim().min(1).max(1000) }),
        z.object({ kind: z.literal("photo"), image: z.string(), text: z.string().trim().max(500).nullish() }),
        z.object({ kind: z.literal("voice"), audio: z.string(), seconds: z.number().int().min(1).max(300) }),
        z.object({
          kind: z.literal("poll"),
          question: z.string().trim().min(3).max(140),
          options: z.array(z.string().trim().min(1).max(60)).min(2).max(5),
          days: z.number().int().min(1).max(14).default(2),
        }),
      ])
      .parse(req.body);
    const answering = replyTo ? await postIn(house, replyTo) : null;
    const values: typeof housePosts.$inferInsert = { houseId: house.id, userId: me, kind: body.kind, replyTo: answering?.id ?? null };
    if (body.kind === "text") values.text = body.text;
    if (body.kind === "photo") {
      values.image = await claimUpload(me, body.image, ["chat", "house"]);
      values.text = body.text ?? null;
    }
    if (body.kind === "voice") {
      values.audio = await claimUpload(me, body.audio, ["voice"]);
      values.seconds = body.seconds;
    }
    if (body.kind === "poll") {
      values.question = body.question;
      values.options = body.options;
      values.closesAt = new Date(Date.now() + body.days * 86400000);
    }
    const [post] = await db.insert(housePosts).values(values).returning();
    const [view] = await postViews([post!], me);
    publish(rooms.house(house.id), "house:post", { houseId: house.slug, post: { ...view, mine: false } });
    // Posting means you've read everything up to here.
    await db.update(houseMembers).set({ lastReadAt: sql`now()` }).where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, me)));
    res.status(201).json(view);
    const author = (view as { by?: { name?: string } | null }).by?.name ?? "Someone";
    // Whoever was replied to hears about it straight away, so the house's own push skips them.
    const repliedTo = answering?.userId && answering.userId !== me ? answering.userId : null;
    if (repliedTo) {
      void notify(
        { userId: repliedTo, actorId: me, kind: "house", text: `replied to you in ${house.name}: ${snippet(post!)}`, target: { house: house.slug } },
        { title: `🏠 ${house.name}`, body: `${author} replied: ${snippet(post!)}`, category: "houses", target: { house: house.slug }, group: `house-${house.slug}` },
      ).catch(() => {});
    }
    void tellMembers(house, post!, author, repliedTo ? [repliedTo] : []);
  });

  /** Like or unlike a message. Its author hears about a new like in their bell. */
  router.post("/:id/posts/:postId/like", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const m = await membership(house.id, me);
    if (m?.status !== "member" && house.hostId !== me) throw new HttpError(403, "not_member", "Join the house to like messages");
    const post = await postIn(house, String(req.params.postId));
    if (post.kind === "system") throw new HttpError(400, "system", "You can't like a house notice");
    const { liked } = z.object({ liked: z.boolean() }).parse(req.body);
    let added = false;
    if (liked) added = (await db.insert(housePostLikes).values({ postId: post.id, userId: me }).onConflictDoNothing().returning()).length > 0;
    else await db.delete(housePostLikes).where(and(eq(housePostLikes.postId, post.id), eq(housePostLikes.userId, me)));
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(housePostLikes).where(eq(housePostLikes.postId, post.id));
    const likes = row?.n ?? 0;
    publish(rooms.house(house.id), "house:like", { houseId: house.slug, postId: post.id, likes });
    if (added && post.userId && post.userId !== me) {
      await notify({ userId: post.userId, actorId: me, kind: "house", text: `liked your message in ${house.name}: ${snippet(post)}`, target: { house: house.slug } }, false);
    }
    res.json({ likes, liked });
  });

  /** Who liked a message, newest first. */
  router.get("/:id/posts/:postId/likes", async (req, res) => {
    const house = await houseOr404(req.params.id);
    if (!(await canReadHouse(house, req.userId))) throw new HttpError(403, "not_member", "Join the house to see this");
    const post = await postIn(house, String(req.params.postId));
    const rows = await db.select({ id: housePostLikes.userId }).from(housePostLikes).where(eq(housePostLikes.postId, post.id)).orderBy(desc(housePostLikes.createdAt)).limit(200);
    const blocked = await hiddenSet(req.userId);
    const people = await peopleByIds(rows.map((r) => r.id));
    res.json({ people: rows.filter((r) => people.has(r.id) && !blocked.has(r.id)).map((r) => people.get(r.id)) });
  });

  /** Delete a message: your own, or any as the host. */
  router.delete("/:id/posts/:postId", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const post = await postIn(house, String(req.params.postId));
    if (post.userId !== me && house.hostId !== me) throw new HttpError(403, "not_yours", "You can only delete your own messages");
    await db.delete(housePosts).where(eq(housePosts.id, post.id));
    publish(rooms.house(house.id), "house:delete", { houseId: house.slug, postId: post.id });
    res.json({ ok: true });
  });

  /** The people in a house: the host first, then who's online, then everyone by when they joined. */
  router.get("/:id/members", async (req, res) => {
    const house = await houseOr404(req.params.id);
    if (!(await canReadHouse(house, req.userId))) throw new HttpError(403, "not_member", "Join the house to see who's in it");
    const rows = await db
      .select({ id: houseMembers.userId, joinedAt: houseMembers.createdAt })
      .from(houseMembers)
      .where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.status, "member"), activeMember))
      .orderBy(houseMembers.createdAt)
      .limit(500);
    if (!rows.some((r) => r.id === house.hostId)) rows.unshift({ id: house.hostId, joinedAt: house.createdAt });
    const blocked = await hiddenSet(req.userId);
    const people = await peopleByIds(rows.map((r) => r.id));
    const following = await followingSet(req.userId, rows.map((r) => r.id));
    const list = rows
      .filter((r) => people.has(r.id) && !blocked.has(r.id))
      .map((r) => ({ person: people.get(r.id)!, host: r.id === house.hostId, isFollowing: following.has(r.id), joinedAt: r.joinedAt.toISOString() }))
      .sort((a, b) => Number(b.host) - Number(a.host) || Number(!!b.person.online) - Number(!!a.person.online));
    res.json({ members: list, total: house.baseMembers + list.length });
  });

  /** The host takes someone out of the house. */
  router.delete("/:id/members/:userId", requireAuth, async (req, res) => {
    const house = await houseOr404(req.params.id);
    if (house.hostId !== currentUserId(req)) throw new HttpError(403, "not_host", "Only the host can remove people");
    if (req.params.userId === house.hostId) throw new HttpError(400, "host", "The host can't be removed");
    await db.delete(houseMembers).where(and(eq(houseMembers.houseId, house.id), eq(houseMembers.userId, String(req.params.userId))));
    publish(rooms.user(String(req.params.userId)), "house:unread", { houseId: house.slug });
    res.json({ ok: true });
  });

  router.post("/:id/posts/:postId/vote", requireAuth, async (req, res) => {
    const me = currentUserId(req);
    const house = await houseOr404(req.params.id);
    const m = await membership(house.id, me);
    if (m?.status !== "member" && house.hostId !== me) throw new HttpError(403, "not_member", "Join the house to vote");
    const { option } = z.object({ option: z.number().int().min(0).max(4) }).parse(req.body);
    const [post] = await db
      .select()
      .from(housePosts)
      .where(and(eq(housePosts.id, parseId(req.params.postId, "poll")), eq(housePosts.houseId, house.id), eq(housePosts.kind, "poll")));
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
