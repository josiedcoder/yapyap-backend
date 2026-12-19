import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { checkIns, taskProgress, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { HttpError } from "./errors.js";
import { level } from "./format.js";
import { addBonus, announceWallet } from "./wallet.js";

// Daily rewards, as on Bigo: a 7-day check-in and a few tasks a day, for viewers and for
// creators. Rewards are bonus coins (gifts only, no Gold for the person who gets them) and
// XP for the level. Days are the person's own: they reset at their midnight.
// Progress is counted by the server from what people actually do, never sent by the app.

export type TaskId = "watch" | "chat" | "follow" | "game" | "gift" | "live30" | "pk" | "viewers20";
type Task = { id: TaskId; goal: number; bonus: number; xp: number };

export const VIEWER_TASKS: Task[] = [
  // Seconds watching lives.
  { id: "watch", goal: 600, bonus: 3, xp: 15 },
  { id: "chat", goal: 1, bonus: 1, xp: 10 },
  { id: "follow", goal: 1, bonus: 1, xp: 10 },
  { id: "game", goal: 1, bonus: 2, xp: 15 },
  { id: "gift", goal: 1, bonus: 3, xp: 20 },
];

export const CREATOR_TASKS: Task[] = [
  // Seconds in one live.
  { id: "live30", goal: 1800, bonus: 10, xp: 30 },
  { id: "pk", goal: 1, bonus: 5, xp: 20 },
  // Real viewers at once.
  { id: "viewers20", goal: 20, bonus: 5, xp: 20 },
];

const TASKS = new Map([...VIEWER_TASKS, ...CREATOR_TASKS].map((t) => [t.id, t]));

/** Bonus coins for day 1 to 7 of a streak (then it starts again at day 1). Premium gets twice. */
export const CHECK_IN_BONUS = [2, 2, 3, 3, 5, 5, 10];
const CHECK_IN_XP = 10;
/** Finishing every creator task: their lives show first on Live for this long. */
const SPOTLIGHT_HOURS = 24;

/** Today and yesterday for a person, in their time zone. */
const today = sql`(now() at time zone coalesce(${users.timezone}, 'UTC'))::date`;

/** Keeps a person's time zone, if it's one Postgres knows. */
export async function setTimezone(userId: string, tz: unknown) {
  if (typeof tz !== "string" || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    await db.execute(sql`select now() at time zone ${tz}`);
  } catch {
    return;
  }
  await db.update(users).set({ timezone: tz }).where(and(eq(users.id, userId), sql`${users.timezone} is distinct from ${tz}`));
}

/**
 * Moves a task forward for these people: adds to it, or keeps the highest value seen
 * ("max", for viewers at once and minutes in one live). Never throws: progress is a bonus,
 * not a reason for what they did to fail.
 */
export function bumpTask(userIds: string[], task: TaskId, by = 1, mode: "add" | "max" = "add") {
  const ids = [...new Set(userIds)].filter(Boolean);
  if (!ids.length || by <= 0) return;
  const next = mode === "add" ? sql`${taskProgress.progress} + excluded.progress` : sql`greatest(${taskProgress.progress}, excluded.progress)`;
  void db
    .execute(
      sql`insert into ${taskProgress} (user_id, day, task, progress)
          select ${users.id}, ${today}, ${task}, ${Math.round(by)} from ${users}
          where ${inArray(users.id, ids)} and ${users.demo} = false
          on conflict (user_id, day, task) do update set progress = ${next}`,
    )
    .catch((err) => logger.warn({ err, task }, "couldn't count task progress"));
}

/** How long a phone stays with the account that last collected rewards on it. */
const DEVICE_DAYS = 7;

/**
 * One phone, one account's rewards: stops new accounts on the same phone piling them up.
 * The phone stays with that account until it has collected nothing on it for a week.
 */
async function claimDevice(deviceId: string | undefined, userId: string) {
  if (!deviceId || !/^[A-Za-z0-9-]{16,64}$/.test(deviceId)) {
    throw new HttpError(400, "no_device", "Update the app to collect rewards");
  }
  const slot = key("reward-device", deviceId);
  const set = await redis.set(slot, userId, { NX: true, EX: DEVICE_DAYS * 86_400 });
  if (set !== "OK" && (await redis.get(slot)) !== userId) {
    throw new HttpError(409, "device_used", "Rewards on this phone go to another account");
  }
  await redis.expire(slot, DEVICE_DAYS * 86_400);
}

/**
 * Days only move forward: someone who changes their time zone can't go back to a day that's
 * already behind a check-in or task they collected.
 */
async function noGoingBack(userId: string, day: string) {
  const [ahead] = await db.execute<{ n: number }>(
    sql`select (exists (select 1 from ${checkIns} where user_id = ${userId} and day > ${day}::date)
             or exists (select 1 from ${taskProgress} where user_id = ${userId} and day > ${day}::date and claimed_at is not null))::int as n`,
  ).then((r) => r.rows);
  if (ahead?.n) throw new HttpError(409, "time_zone", "Your rewards reset at midnight. Come back tomorrow.");
}

async function dayOf(userId: string) {
  const [row] = await db
    .select({ day: sql<string>`${today}::text`, premiumUntil: users.premiumUntil, demo: users.demo })
    .from(users)
    .where(eq(users.id, userId));
  if (!row) throw new HttpError(401, "unauthenticated", "Sign in again");
  if (row.demo) throw new HttpError(403, "sample", "Sample accounts don't get rewards");
  return { day: row.day, premium: !!row.premiumUntil && row.premiumUntil > new Date() };
}

const yesterdayOf = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
/** Day 1 to 7 of the weekly cycle for a streak of n days. */
const cycleDay = (streak: number) => ((streak - 1) % 7) + 1;

/** Everything the rewards page shows. */
export async function rewardsView(userId: string) {
  const { day, premium } = await dayOf(userId);
  const yesterday = yesterdayOf(day);
  const [[u], ins, progress] = await Promise.all([
    db
      .select({ bonusCoins: users.bonusCoins, xp: users.xp, coinsSpent: users.coinsSpent, spotlightUntil: users.spotlightUntil })
      .from(users)
      .where(eq(users.id, userId)),
    db
      .select()
      .from(checkIns)
      .where(and(eq(checkIns.userId, userId), inArray(checkIns.day, [day, yesterday]))),
    db
      .select()
      .from(taskProgress)
      .where(and(eq(taskProgress.userId, userId), eq(taskProgress.day, day))),
  ]);
  const todayIn = ins.find((c) => c.day === day);
  const lastIn = ins.find((c) => c.day === yesterday);
  // The streak so far: today's if they've checked in, else yesterday's (still alive), else none.
  const streak = todayIn?.streak ?? lastIn?.streak ?? 0;
  // Which day of the 7 today is (or would be once they check in).
  const todayCycle = todayIn ? cycleDay(todayIn.streak) : cycleDay(streak + 1);
  const view = (t: Task) => {
    const p = progress.find((r) => r.task === t.id);
    return { id: t.id, goal: t.goal, progress: Math.min(t.goal, p?.progress ?? 0), bonus: t.bonus, xp: t.xp, claimed: !!p?.claimedAt };
  };
  const viewer = VIEWER_TASKS.map(view);
  const creator = CREATOR_TASKS.map(view);
  const score = (u?.coinsSpent ?? 0) + (u?.xp ?? 0);
  const lv = level(score);
  const ready = [...viewer, ...creator].filter((t) => !t.claimed && t.progress >= t.goal).length + (todayIn ? 0 : 1);
  return {
    day,
    premium,
    checkIn: {
      done: !!todayIn,
      streak,
      today: todayCycle,
      rewards: CHECK_IN_BONUS.map((b) => b * (premium ? 2 : 1)),
      xp: CHECK_IN_XP,
    },
    viewer,
    creator,
    spotlightUntil: u?.spotlightUntil && u.spotlightUntil > new Date() ? u.spotlightUntil.toISOString() : null,
    spotlightHours: SPOTLIGHT_HOURS,
    bonusCoins: u?.bonusCoins ?? 0,
    level: { level: lv, score, from: 50 * (lv - 1) ** 2, to: 50 * lv ** 2, xp: u?.xp ?? 0 },
    /** Rewards waiting to be collected, for the dot on the way in. */
    ready,
  };
}

export async function checkIn(userId: string, deviceId: string | undefined) {
  const { day, premium } = await dayOf(userId);
  await noGoingBack(userId, day);
  await claimDevice(deviceId, userId);
  const result = await db.transaction(async (tx) => {
    const [last] = await tx
      .select({ streak: checkIns.streak })
      .from(checkIns)
      .where(and(eq(checkIns.userId, userId), eq(checkIns.day, yesterdayOf(day))));
    const streak = (last?.streak ?? 0) + 1;
    const reward = CHECK_IN_BONUS[cycleDay(streak) - 1]! * (premium ? 2 : 1);
    const added = await tx.insert(checkIns).values({ userId, day, streak, reward }).onConflictDoNothing().returning();
    if (!added.length) throw new HttpError(409, "checked_in", "You've already checked in today");
    const after = await addBonus(tx, userId, reward, CHECK_IN_XP, "check_in", `Day ${cycleDay(streak)} check-in`);
    return { streak, reward, bonusCoins: after.bonusCoins };
  });
  announceWallet(userId, { bonusCoins: result.bonusCoins });
  return { ...result, xp: CHECK_IN_XP };
}

export async function claimTask(userId: string, taskId: string, deviceId: string | undefined) {
  const task = TASKS.get(taskId as TaskId);
  if (!task) throw new HttpError(400, "bad_task", "That task doesn't exist");
  const { day } = await dayOf(userId);
  const [p] = await db
    .select()
    .from(taskProgress)
    .where(and(eq(taskProgress.userId, userId), eq(taskProgress.day, day), eq(taskProgress.task, task.id)));
  if (p?.claimedAt) throw new HttpError(409, "claimed", "You've already collected this one");
  if (!p || p.progress < task.goal) throw new HttpError(409, "not_done", "Finish the task first");
  await noGoingBack(userId, day);
  await claimDevice(deviceId, userId);
  const creator = CREATOR_TASKS.some((t) => t.id === task.id);
  const result = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(taskProgress)
      .set({ claimedAt: sql`now()` })
      .where(and(eq(taskProgress.userId, userId), eq(taskProgress.day, day), eq(taskProgress.task, task.id), sql`${taskProgress.claimedAt} is null`))
      .returning();
    if (!claimed) throw new HttpError(409, "claimed", "You've already collected this one");
    const after = await addBonus(tx, userId, task.bonus, task.xp, "task", "Daily task");
    let spotlight = false;
    if (creator) {
      const [done] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(taskProgress)
        .where(
          and(
            eq(taskProgress.userId, userId),
            eq(taskProgress.day, day),
            inArray(
              taskProgress.task,
              CREATOR_TASKS.map((t) => t.id),
            ),
            sql`${taskProgress.claimedAt} is not null`,
          ),
        );
      if ((done?.n ?? 0) >= CREATOR_TASKS.length) {
        await tx
          .update(users)
          .set({ spotlightUntil: sql`now() + make_interval(hours => ${SPOTLIGHT_HOURS})` })
          .where(eq(users.id, userId));
        spotlight = true;
      }
    }
    return { bonusCoins: after.bonusCoins, spotlight };
  });
  announceWallet(userId, { bonusCoins: result.bonusCoins });
  return { task: task.id, bonus: task.bonus, xp: task.xp, ...result };
}
