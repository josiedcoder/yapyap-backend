import { and, desc, eq, gt, inArray, isNull, lt, ne, not, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { checkIns, follows, gameMatches, lives, profileVisits, pushTokens, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { unreadMessages } from "../routes/conversations.js";
import { notify, pushOnly } from "./notify.js";
import { isPremium } from "./chats.js";
import type { PushMessage } from "./push.js";
import { peopleByIds } from "./views.js";

/**
 * The pushes that keep people coming back, the way Bigo and the like do it:
 * - "your move" in an online match when you've left the app, and how the match ended;
 * - someone visited your profile (names only for Premium, like the Visitors page);
 * - someone @mentioned you in a live's chat;
 * - a daily nudge for people who haven't opened the app in a while, picked from what's
 *   actually waiting for them (unread chats, new followers, visitors, someone they follow
 *   live), else a live that's busy in their country, else a light suggestion.
 * All of it is spaced out with Redis keys so nobody gets spammed, and the daily nudge only
 * goes out in the evening where the person lives.
 */

/** Sets a key if it isn't there. True when this call set it, so the push should go. */
async function once(name: string, seconds: number) {
  try {
    return (await redis.set(key("nudge", name), "1", { NX: true, EX: seconds })) === "OK";
  } catch (err) {
    logger.warn({ err }, "couldn't check a nudge key");
    return false;
  }
}

async function online(userId: string) {
  const [row] = await db.select({ until: users.onlineUntil }).from(users).where(eq(users.id, userId));
  return !!row?.until && row.until > new Date();
}

const isCpu = (id: string) => id.startsWith("cpu:");

type MatchRow = typeof gameMatches.$inferSelect;

/** After a move: if the turn passed to someone who isn't in the app, tell them it's their move. */
export async function turnNudge(m: MatchRow, gameName: string) {
  try {
    const seats = m.seats ?? [];
    if (m.status === "done") return void (await resultNudge(m, gameName));
    if (m.status !== "playing" || m.liveId) return;
    const s = m.state as { turn?: number } | null;
    const who = typeof s?.turn === "number" ? seats[s.turn] : undefined;
    if (!who || isCpu(who) || (await online(who))) return;
    // One a match every few minutes: a fast game doesn't buzz the phone on every move.
    if (!(await once(`turn:${m.id}:${who}`, 5 * 60))) return;
    const others = seats.filter((id) => id !== who && !isCpu(id));
    const names = await peopleByIds(others.slice(0, 1));
    const rival = names.get(others[0] ?? "")?.name;
    await pushOnly(who, {
      title: `🎲 Your move in ${gameName}`,
      body: rival ? `${rival} is waiting for you. Play before the clock runs out!` : "Everyone's waiting for you. Play before the clock runs out!",
      category: "lives",
      target: { match: m.id },
      from: others[0] ?? null,
      group: `match-${m.id}`,
    });
  } catch (err) {
    logger.warn({ err }, "couldn't send a turn push");
  }
}

/** When an online match ends, people who weren't watching hear how it went. */
async function resultNudge(m: MatchRow, gameName: string) {
  if (m.liveId || m.solo) return;
  const people = (m.seats ?? []).filter((id) => !isCpu(id));
  for (const id of people) {
    if (await online(id)) continue;
    if (!(await once(`result:${m.id}:${id}`, 24 * 3600))) continue;
    const won = m.winnerId === id;
    await pushOnly(id, {
      title: won ? `🏆 You won at ${gameName}!` : m.winnerId ? `${gameName}: so close` : `${gameName}: it's over`,
      body: won ? "Your rank just went up. Fancy another round?" : "Ask for a rematch and win it back.",
      category: "lives",
      target: { match: m.id },
      group: `match-${m.id}`,
    });
  }
}

/** Someone looked at your profile. At most one push every 3 hours. */
export async function visitNudge(userId: string, visitorId: string) {
  try {
    if (await online(userId)) return;
    if (!(await once(`visit:${userId}`, 3 * 3600))) return;
    const premium = await isPremium(userId);
    const visitor = premium ? (await peopleByIds([visitorId])).get(visitorId) : undefined;
    // peopleByIds leaves out hidden accounts: those visits stay quiet.
    if (premium && !visitor) return;
    await pushOnly(userId, {
      title: "👀 Someone checked you out",
      body: visitor ? `${visitor.name} just visited your profile` : "Someone just visited your profile. See who it was.",
      category: "follows",
      target: { page: "visitors" },
      from: visitor ? visitorId : null,
      group: "visits",
    });
  } catch (err) {
    logger.warn({ err }, "couldn't send a visit push");
  }
}

/** @handles in a live's chat: each person mentioned gets a bell entry and a push. */
export async function mentionNudge(liveId: string, fromId: string, text: string) {
  const handles = [...new Set([...text.matchAll(/@([a-z0-9._]{2,30})/gi)].map((m) => m[1]!.toLowerCase()))].slice(0, 5);
  if (!handles.length) return;
  try {
    const found = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(sql`lower(${users.handle})`, handles), ne(users.id, fromId)));
    const quote = text.length > 80 ? `${text.slice(0, 79)}…` : text;
    for (const { id } of found) {
      if (!(await once(`mention:${liveId}:${id}`, 10 * 60))) continue;
      await notify({ userId: id, actorId: fromId, kind: "mention", text: `mentioned you in a live: “${quote}”`, target: { live: liveId } });
    }
  } catch (err) {
    logger.warn({ err }, "couldn't send mention pushes");
  }
}

// ---------- The daily nudge ----------

/** Hours from UTC, for the countries most people are in. Others get West Africa time. */
const UTC_OFFSET: Record<string, number> = {
  NG: 1, GH: 0, KE: 3, ZA: 2, EG: 2, MA: 1, DZ: 1, TN: 1, ET: 3, TZ: 3, UG: 3, RW: 2, CM: 1, CI: 0, SN: 0, ZM: 2, ZW: 2, AO: 1, CD: 1, BJ: 1, TG: 0, SL: 0, LR: 0, GM: 0,
  GB: 0, IE: 0, PT: 0, FR: 1, DE: 1, ES: 1, IT: 1, NL: 1, BE: 1, SE: 1, NO: 1, PL: 1, CH: 1, AT: 1, GR: 2, RO: 2, UA: 2, TR: 3, RU: 3,
  AE: 4, SA: 3, QA: 3, KW: 3, IL: 2, IN: 5.5, PK: 5, BD: 6, LK: 5.5, NP: 5.75, ID: 7, MY: 8, SG: 8, PH: 8, TH: 7, VN: 7, CN: 8, HK: 8, TW: 8, JP: 9, KR: 9, AU: 10, NZ: 12,
  US: -5, CA: -5, MX: -6, BR: -3, AR: -3, CO: -5, PE: -5, CL: -4, VE: -4, JM: -5, TT: -4,
};

const localHour = (country: string | null) => {
  const h = new Date().getUTCHours() + new Date().getUTCMinutes() / 60 + (UTC_OFFSET[country ?? ""] ?? 1);
  return ((h % 24) + 24) % 24;
};

/** Evening, when lives are busiest. */
const PRIME = (h: number) => h >= 19 && h < 21.5;

/** The longer someone's been away, the further apart the nudges; after three months, none. */
function gapHours(awayDays: number) {
  if (awayDays < 3) return 20;
  if (awayDays < 14) return 44;
  if (awayDays < 30) return 96;
  return 168;
}

const SUGGESTIONS: Omit<PushMessage, "category">[] = [
  { title: "🎲 Players are online now", body: "Ludo, Whot, Chess and more: play a real person in seconds.", target: { page: "games" } },
  { title: "😍 New faces near you", body: "People in your area just joined. Say hi on Discover.", target: { page: "discover" } },
  { title: "🔥 Lives are busy tonight", body: "Hosts are live right now. Drop in, chat and send some love.", target: { page: "home" } },
  { title: "🏆 Rankings are moving", body: "See who's on top this week, and how close you are.", target: { page: "rankings" } },
  { title: "🎤 Your fans are online", body: "Evenings are the best time to go live. Start one in a tap.", target: { page: "home" } },
];

export async function pickNudge(u: { id: string; country: string | null; away: Date }): Promise<PushMessage | null> {
  const unread = await unreadMessages(u.id);
  if (unread > 0) {
    return { title: "💬 Messages waiting", body: unread === 1 ? "You have an unread message. Don't leave them hanging!" : `You have ${unread} unread messages. Don't leave them hanging!`, category: "messages", target: { page: "messages" } };
  }
  const [fans] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(follows)
    .where(and(eq(follows.followeeId, u.id), gt(follows.createdAt, u.away)));
  if ((fans?.n ?? 0) > 0) {
    const n = fans!.n;
    return { title: "👋 You've got new followers", body: n === 1 ? "Someone new followed you while you were away." : `${n} people followed you while you were away.`, category: "follows", target: { page: "me" } };
  }
  const [seen] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(profileVisits)
    .where(and(eq(profileVisits.userId, u.id), gt(profileVisits.at, u.away)));
  if ((seen?.n ?? 0) > 0) {
    const n = seen!.n;
    return { title: "👀 People checked you out", body: n === 1 ? "Someone visited your profile. See who it was." : `${n} people visited your profile. See who they were.`, category: "follows", target: { page: "visitors" } };
  }
  // Someone they follow, live right now (real lives only).
  const [fav] = await db
    .select({ id: lives.id, hostId: lives.hostId, title: lives.title, cover: lives.cover })
    .from(lives)
    .innerJoin(follows, and(eq(follows.followeeId, lives.hostId), eq(follows.followerId, u.id)))
    .where(and(eq(lives.status, "live"), eq(lives.demo, false)))
    .orderBy(desc(lives.viewers))
    .limit(1);
  if (fav) {
    const host = (await peopleByIds([fav.hostId])).get(fav.hostId);
    if (host) return { title: `🔴 ${host.name} is live now`, body: fav.title ? `“${fav.title}” · join before it ends` : "Join before it ends!", category: "lives", target: { live: fav.id }, from: fav.hostId, image: fav.cover };
  }
  // The busiest real live in their country.
  const [busy] = u.country
    ? await db
        .select({ id: lives.id, hostId: lives.hostId, viewers: lives.viewers, title: lives.title, cover: lives.cover })
        .from(lives)
        .innerJoin(users, eq(users.id, lives.hostId))
        .where(and(eq(lives.status, "live"), eq(lives.demo, false), eq(users.country, u.country), ne(lives.hostId, u.id)))
        .orderBy(desc(lives.viewers))
        .limit(1)
    : [];
  if (busy && busy.viewers >= 3) {
    const host = (await peopleByIds([busy.hostId])).get(busy.hostId);
    if (host) return { title: `🔥 ${host.name} is live`, body: `${busy.viewers} people are watching${busy.title ? ` “${busy.title}”` : ""}. Come say hi!`, category: "highlights", target: { live: busy.id }, from: busy.hostId, image: busy.cover };
  }
  const pick = SUGGESTIONS[Math.floor(Math.random() * SUGGESTIONS.length)]!;
  return { ...pick, category: "highlights" };
}

export async function runNudges() {
  // One server at a time (a little under the 10-minute tick, so the next tick still runs).
  if (!(await once("run", 9 * 60))) return;
  await premiumEnding();
  await streakReminders();
  const sixHoursAgo = new Date(Date.now() - 6 * 3600_000);
  const away = sql<Date>`coalesce(${users.onlineUntil}, ${users.createdAt})`;
  const candidates = await db
    .selectDistinct({ id: users.id, country: users.country, away })
    .from(users)
    .innerJoin(pushTokens, eq(pushTokens.userId, users.id))
    .where(
      and(
        eq(users.demo, false),
        lt(away, sixHoursAgo),
        gt(away, sql`now() - interval '90 days'`),
        not(sql`'highlights' = any(${users.pushMuted})`),
        or(isNull(users.onlineUntil), lt(users.onlineUntil, sixHoursAgo)),
      ),
    )
    .limit(2000);
  let sent = 0;
  for (const c of candidates) {
    if (!PRIME(localHour(c.country))) continue;
    const awayAt = new Date(c.away);
    const days = (Date.now() - awayAt.getTime()) / 86_400_000;
    if (!(await once(`daily:${c.id}`, gapHours(days) * 3600))) continue;
    try {
      const msg = await pickNudge({ id: c.id, country: c.country, away: awayAt });
      if (msg) {
        await pushOnly(c.id, { ...msg, group: "nudge" });
        sent++;
      }
    } catch (err) {
      logger.warn({ err, user: c.id }, "couldn't send a nudge");
    }
    if (sent >= 500) break;
  }
  if (sent) logger.info({ sent }, "sent daily nudges");
}

/**
 * In their evening (7 to 10 pm their time), people who checked in yesterday but not yet today
 * get one reminder that the streak ends at midnight. Streaks of 2 days or more only.
 */
async function streakReminders() {
  const tz = sql`coalesce(${users.timezone}, 'UTC')`;
  const localToday = sql`(now() at time zone ${tz})::date`;
  const due = await db
    .select({ id: users.id, streak: checkIns.streak, day: sql<string>`${localToday}::text` })
    .from(users)
    .innerJoin(checkIns, and(eq(checkIns.userId, users.id), eq(checkIns.day, sql`${localToday} - 1`)))
    .where(
      and(
        eq(users.demo, false),
        gt(checkIns.streak, 1),
        sql`extract(hour from now() at time zone ${tz}) between 19 and 21`,
        sql`not exists (select 1 from ${checkIns} t where t.user_id = ${users.id} and t.day = ${localToday})`,
        sql`exists (select 1 from ${pushTokens} p where p.user_id = ${users.id})`,
        not(sql`'highlights' = any(${users.pushMuted})`),
      ),
    )
    .limit(1000);
  for (const u of due) {
    if (!(await once(`streak:${u.id}:${u.day}`, 2 * 86_400))) continue;
    await pushOnly(u.id, {
      title: `🔥 Keep your ${u.streak}-day streak`,
      body: "Check in before midnight to keep it going and collect today's bonus coins.",
      category: "highlights",
      target: { page: "rewards" },
    }).catch((err) => logger.warn({ err, user: u.id }, "couldn't send a streak reminder"));
  }
}

/** A day before Premium runs out, once per Premium period. */
async function premiumEnding() {
  const due = await db
    .select({ id: users.id, until: users.premiumUntil })
    .from(users)
    .where(and(eq(users.demo, false), gt(users.premiumUntil, sql`now() + interval '20 hours'`), lt(users.premiumUntil, sql`now() + interval '26 hours'`)))
    .limit(500);
  for (const u of due) {
    if (!(await once(`premium:${u.id}:${u.until?.toISOString().slice(0, 10)}`, 3 * 86_400))) continue;
    await pushOnly(u.id, {
      title: "👑 Your Premium ends tomorrow",
      body: "Keep unlimited chats, your visitors list and the Discover boost. Renew in a tap.",
      category: "highlights",
      target: { page: "premium" },
    });
  }
}

let timer: NodeJS.Timeout | undefined;
/** Checks every 10 minutes who's due a nudge (the evening window is two and a half hours wide). */
export function startNudges() {
  if (timer) return;
  timer = setInterval(() => void runNudges().catch((err) => logger.warn({ err }, "nudges failed")), 10 * 60_000);
  timer.unref();
}
