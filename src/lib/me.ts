import { eq, inArray, sql } from "drizzle-orm";
import { config } from "../config.js";
import { isAdminEmail } from "./admin.js";
import { db } from "../db/client.js";
import { freeChatsUsed } from "./chats.js";
import { boostOf } from "./premium.js";
import { follows, users } from "../db/schema.js";
import { mediaUrl } from "../storage.js";
import { HttpError } from "./errors.js";
import { handleSchema } from "./params.js";
import { isVideoKey } from "./uploads.js";
import { followerCount, toPerson } from "./views.js";

/** The signed-in person's own view: their Person plus balances and settings. */
export async function meView(userId: string) {
  const [row] = await db
    .select({
      user: users,
      followers: followerCount,
      following: sql<number>`(select count(*)::int from ${follows} where ${follows.followerId} = ${users.id})`,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!row) throw new HttpError(401, "unauthenticated", "Your account wasn't found. Sign in again.");
  const u = row.user;
  return {
    ...toPerson(u, row.followers),
    // Your own town, even while you're hidden from others.
    town: u.town,
    region: u.region,
    interests: u.interests,
    discoverable: u.discoverable,
    hideFollows: u.hideFollows,
    hideLastSeen: u.hideLastSeen,
    isAdmin: isAdminEmail(u.email),
    gender: u.gender,
    // Keys too, so the app can keep, drop or reorder photos it didn't just upload.
    photos: u.photos.map((key) => ({ key, url: mediaUrl(key), video: isVideoKey(key) })).filter((p) => !!p.url),
    email: u.email,
    bio: u.bio,
    languages: u.languages,
    coins: u.coins,
    bonusCoins: u.bonusCoins,
    stars: u.stars,
    coinsSpent: u.coinsSpent,
    xp: u.xp,
    // Chats aren't gated by gifts any more; older app versions still read this.
    giftToMessage: null,
    premium: !!u.premiumUntil && u.premiumUntil > new Date(),
    premiumUntil: u.premiumUntil?.toISOString() ?? null,
    boost: boostOf(u.boostUntil),
    chats: { freePerMonth: config.FREE_CHATS_PER_MONTH, freeLeft: Math.max(0, config.FREE_CHATS_PER_MONTH - (await freeChatsUsed(u.id))), price: config.CHAT_UNLOCK_COINS },
    profileDone: u.profileDone,
    followingCount: row.following,
    hasPassword: !!u.passwordHash,
    joined: u.createdAt.toISOString(),
  };
}

/** A free handle made from a name: "Nkechi Obi" → nkechi.obi, then nkechi.obi2… */
export async function freeHandle(name: string) {
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, ".")
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 20) || "yapper";
  const padded = base.length < 3 ? `${base}.yap` : base;
  for (let i = 0; i < 50; i++) {
    const candidate = i === 0 ? padded : `${padded}${Math.floor(Math.random() * 9000) + 100}`;
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.handle, candidate));
    if (!taken) return candidate;
  }
  return `${padded}${Date.now().toString(36)}`;
}

/** Free usernames made from a first and last name: nkechi.obi, nkechiobi, obi.nkechi, nkechi.o, nkechi24… */
export async function handleIdeas(name: string, userId: string, count = 4) {
  const words = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  const first = (words[0] ?? "").slice(0, 14);
  const last = (words.length > 1 ? words[words.length - 1]! : "").slice(0, 14);
  const num = (lo: number, hi: number) => String(lo + Math.floor(Math.random() * (hi - lo)));
  const ideas = [
    ...(first && last ? [`${first}.${last}`, `${first}${last}`, `${first}_${last}`, `${last}.${first}`, `${first}.${last[0]}`, `${first}.${last}${num(10, 100)}`] : []),
    ...(first ? [first, `${first}.live`, `its.${first}`, `${first}${num(10, 100)}`, `${first}_${num(100, 1000)}`, `${first}.${num(100, 1000)}`] : []),
    `yapper${num(1000, 10000)}`,
  ];
  const valid = [...new Set(ideas)].filter((h) => handleSchema.safeParse(h).success);
  const taken = valid.length ? await db.select({ id: users.id, handle: users.handle }).from(users).where(inArray(users.handle, valid)) : [];
  const busy = new Set(taken.filter((t) => t.id !== userId).map((t) => t.handle));
  return valid.filter((h) => !busy.has(h)).slice(0, count);
}
