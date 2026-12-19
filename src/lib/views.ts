import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { accountHides, blocks, follows, users } from "../db/schema.js";
import { mediaUrl } from "../storage.js";
import { compact, level } from "./format.js";
import { isVideoKey } from "./uploads.js";

export type UserRow = typeof users.$inferSelect;

/** What the app calls a Person: enough for an avatar, a name and a tile. */
export type Person = {
  id: string;
  handle: string;
  name: string;
  initial: string;
  avatar: string | null;
  photo: string | null;
  verified: boolean;
  /** YapLive Premium: a crown by the name, a gold name in lives. */
  premium: boolean;
  city: string | null;
  country: string | null;
  /** The area they're in, e.g. Wuse. Null for people hidden from Discover. */
  town: string | null;
  job: string | null;
  nationality: string | null;
  followers: string;
  followerCount: number;
  /** Level (coins spent plus XP from daily rewards) and charm level (Stars earned), as on Bigo. */
  level: number;
  charm: number;
  starsTotal: number;
  online: boolean;
  /** A seeded sample person: labelled in the app, and nobody can spend coins on them. */
  demo: boolean;
  /** The YapLive Support account (support chats). */
  support: boolean;
  /** When they were last in the app (null while online, or never seen). */
  lastSeen: string | null;
};

const followerCount = sql<number>`(${users.baseFollowers} + (select count(*)::int from ${follows} where ${follows.followeeId} = ${users.id}))`;

export function initialOf(name: string) {
  return (name.replace(/^(DJ|Auntie|Uncle|MC)\s+/i, "")[0] ?? "?").toUpperCase();
}

export function toPerson(row: UserRow, followers = 0): Person {
  return {
    id: row.id,
    handle: row.handle,
    name: row.name,
    initial: initialOf(row.name),
    avatar: mediaUrl(row.avatar),
    photo: mediaUrl(row.photo ?? row.avatar),
    verified: row.verified,
    premium: !!row.premiumUntil && row.premiumUntil > new Date(),
    city: row.city,
    country: row.country,
    town: row.discoverable ? row.town : null,
    job: row.job,
    nationality: row.nationality,
    followers: compact(followers),
    followerCount: followers,
    level: level(row.coinsSpent + row.xp),
    charm: level(row.starsTotal),
    starsTotal: row.starsTotal,
    online: row.demo || (!!row.onlineUntil && row.onlineUntil > new Date()),
    demo: row.demo,
    support: row.support,
    // Online is "seen in the last two minutes", so they were last here two minutes before it ran out.
    // Hidden on request (settings).
    lastSeen: !row.demo && !row.hideLastSeen && row.onlineUntil && row.onlineUntil <= new Date() ? new Date(row.onlineUntil.getTime() - 120_000).toISOString() : null,
  };
}

/** A person's slideshow: photos and short videos, in their order. People who never set one show their photo (or avatar). */
export function galleryOf(row: UserRow): { url: string; video: boolean }[] {
  const keys = row.photos.length ? row.photos : [row.photo ?? row.avatar].filter((k): k is string => !!k);
  return keys.flatMap((k) => {
    const url = mediaUrl(k);
    return url ? [{ url, video: isVideoKey(k) }] : [];
  });
}

/** People by id, with follower counts, in one query. */
export async function peopleByIds(ids: string[]): Promise<Map<string, Person>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await db.select({ user: users, followers: followerCount }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.user.id, toPerson(r.user, r.followers)]));
}

export async function personById(id: string) {
  return (await peopleByIds([id])).get(id) ?? null;
}

/** People this person follows, as a set, for "following" flags. */
export async function followingSet(viewerId: string | undefined, among?: string[]) {
  if (!viewerId) return new Set<string>();
  if (among && !among.length) return new Set<string>();
  const rows = await db
    .select({ id: follows.followeeId })
    .from(follows)
    .where(and(eq(follows.followerId, viewerId), among ? inArray(follows.followeeId, among) : undefined));
  return new Set(rows.map((r) => r.id));
}

/** Everyone this person blocked or was blocked by, or an admin hid them from: hidden from each other. */
export async function hiddenSet(viewerId: string | undefined) {
  if (!viewerId) return new Set<string>();
  const [blockRows, hidden] = await Promise.all([
    db
      .select({ a: blocks.blockerId, b: blocks.blockedId })
      .from(blocks)
      .where(sql`${blocks.blockerId} = ${viewerId} or ${blocks.blockedId} = ${viewerId}`),
    hideSet(viewerId),
  ]);
  for (const r of blockRows) hidden.add(r.a === viewerId ? r.b : r.a);
  return hidden;
}

/** Only the accounts an admin hid this person from. */
export async function hideSet(viewerId: string | undefined) {
  if (!viewerId) return new Set<string>();
  const rows = await db
    .select({ a: accountHides.aId, b: accountHides.bId })
    .from(accountHides)
    .where(sql`${accountHides.aId} = ${viewerId} or ${accountHides.bId} = ${viewerId}`);
  return new Set(rows.map((r) => (r.a === viewerId ? r.b : r.a)));
}

export { followerCount };

/** Is this a seeded sample person? Coins can't be spent on them (gifts, tickets, houses). */
export async function isSample(userId: string) {
  const [row] = await db.select({ demo: users.demo, support: users.support }).from(users).where(eq(users.id, userId));
  return !!row?.demo || !!row?.support;
}

export const SAMPLE_NO_COINS = "This is a sample account. Gifts and paid extras go to real people only.";
