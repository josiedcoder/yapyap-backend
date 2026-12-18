import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { users, verificationRequests } from "../db/schema.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { deleteObject, getObject } from "../storage.js";
import { HttpError, notFound } from "./errors.js";
import { facesIn, similarity, type Face } from "./face.js";
import { notify } from "./notify.js";

// Getting the blue tick: the person records a short video following the face steps (look at
// the camera, turn left, turn right, blink) and adds a photo of a government ID. An admin
// compares them with the profile and approves or declines. The files are private (never at a
// public link) and deleted once it's decided.
//
// Older selfie ticks (verifiedAt set) still go if the main photo changes to a different face.

const MATCHES_PROFILE = 0.55;
const REQUESTS_PER_DAY = 3;

export const ID_TYPES = ["national_id", "passport", "drivers_licence", "voters_card", "other"] as const;

async function facesOf(value: string) {
  try {
    return await facesIn(await getObject(value));
  } catch (err) {
    if ((err as Error).message === "not_jpeg") return null;
    throw err;
  }
}

async function bestMatch(face: Face, others: Face[]) {
  let best = 0;
  for (const o of others) best = Math.max(best, await similarity(face, o));
  return best;
}

async function adminIds() {
  const emails = config.ADMIN_EMAILS.map((e) => e.toLowerCase());
  if (!emails.length) return [];
  const rows = await db.select({ id: users.id }).from(users).where(inArray(sql`lower(${users.email})`, emails));
  return rows.map((r) => r.id);
}

/** Their latest request, for the Get verified screen. */
export async function verificationStatus(userId: string) {
  const [[u], [last]] = await Promise.all([
    db.select({ verified: users.verified }).from(users).where(eq(users.id, userId)),
    db.select().from(verificationRequests).where(eq(verificationRequests.userId, userId)).orderBy(desc(verificationRequests.createdAt)).limit(1),
  ]);
  return {
    verified: !!u?.verified,
    status: u?.verified ? ("approved" as const) : (last?.status ?? null),
    note: last?.status === "rejected" ? last.note : null,
    submittedAt: last?.createdAt.toISOString() ?? null,
  };
}

export async function requestVerification(userId: string, body: { video: string; idPhoto: string; idType: (typeof ID_TYPES)[number] }) {
  const [u] = await db.select({ verified: users.verified, name: users.name }).from(users).where(eq(users.id, userId));
  if (u?.verified) throw new HttpError(409, "already_verified", "You’re already verified.");
  const [pending] = await db
    .select({ id: verificationRequests.id })
    .from(verificationRequests)
    .where(and(eq(verificationRequests.userId, userId), eq(verificationRequests.status, "pending")));
  if (pending) throw new HttpError(409, "pending", "We’re already looking at your request. You’ll get a notification when it’s done.");
  const tries = key("verify-requests", userId, new Date().toISOString().slice(0, 10));
  const n = await redis.incr(tries);
  if (n === 1) await redis.expire(tries, 86_400);
  if (n > REQUESTS_PER_DAY) throw new HttpError(429, "too_many_tries", "You’ve sent a few today. Try again tomorrow.");

  await db.insert(verificationRequests).values({ userId, video: body.video, idPhoto: body.idPhoto, idType: body.idType });
  // Admins hear about it, and the bell takes them to the list.
  const admins = await adminIds();
  void notify(
    admins.map((id) => ({ userId: id, actorId: userId, kind: "account" as const, text: "asked for the blue tick. Check their ID and face video.", target: { page: "verifications" } })),
    { title: "Verification request", body: `${u?.name ?? "Someone"} asked for the blue tick.` },
  );
}

const forget = (keys: (string | null)[]) =>
  Promise.allSettled(keys.filter((k): k is string => !!k).map((k) => deleteObject(k))).then((r) => {
    for (const x of r) if (x.status === "rejected") logger.warn({ err: x.reason }, "couldn't delete a verification file");
  });

const TOLD_APPROVED = { text: "Your account is verified. You have a blue tick now, and you can host events in person.", push: { title: "You’re verified ✓", body: "You have a blue tick now, and you can host events in person." } };

/** Gives the tick and tells them, once. */
async function giveTick(userId: string) {
  const [was] = await db.select({ verified: users.verified }).from(users).where(eq(users.id, userId));
  await db.update(users).set({ verified: true, verifiedAt: null }).where(eq(users.id, userId));
  if (!was?.verified) void notify({ userId, actorId: null, kind: "account", text: TOLD_APPROVED.text, target: { user: userId } }, TOLD_APPROVED.push);
}

/**
 * An admin's decision. Approving gives the tick (with no selfie time, so a new photo doesn't
 * take it away); declining says why. Either way the files are deleted and they're told.
 */
export async function decideVerification(requestId: string, adminId: string, approve: boolean, note?: string | null) {
  const [row] = await db.select().from(verificationRequests).where(eq(verificationRequests.id, requestId));
  if (!row) throw notFound("request");
  const [done] = await db
    .update(verificationRequests)
    .set({ status: approve ? "approved" : "rejected", note: approve ? null : (note ?? null), reviewedBy: adminId, reviewedAt: sql`now()`, video: null, idPhoto: null })
    .where(and(eq(verificationRequests.id, requestId), eq(verificationRequests.status, "pending")))
    .returning({ id: verificationRequests.id });
  if (!done) throw new HttpError(409, "decided", "Someone already decided this one.");
  await forget([row.video, row.idPhoto]);
  if (approve) await giveTick(row.userId);
  else {
    const why = note ? `: ${note.replace(/[.!?\s]+$/, "")}.` : ".";
    const text = `We couldn’t verify your account${why} Tap to try again.`;
    void notify({ userId: row.userId, actorId: null, kind: "account", text, target: { page: "verify" } }, { title: "Verification", body: text });
  }
}

/** The tick given straight from a profile: also closes any request they had waiting. */
export async function grantTick(userId: string, adminId: string) {
  const open = await db
    .select()
    .from(verificationRequests)
    .where(and(eq(verificationRequests.userId, userId), eq(verificationRequests.status, "pending")));
  for (const r of open) await decideVerification(r.id, adminId, true).catch(() => {});
  await giveTick(userId);
}

/**
 * A selfie-verified person who changes their main photo or avatar keeps the tick only if
 * the new picture is the same face as the one it replaces.
 */
export async function recheckPhoto(userId: string, before: string | null, after: string | null) {
  if (!after || after === before) return;
  try {
    const [newFaces, oldFaces] = await Promise.all([facesOf(after), before ? facesOf(before) : Promise.resolve(null)]);
    let keep = false;
    if (newFaces?.length && oldFaces?.length) {
      for (const f of newFaces) if ((await bestMatch(f, oldFaces)) >= MATCHES_PROFILE) keep = true;
    }
    if (!keep) {
      await db.update(users).set({ verified: false, verifiedAt: null }).where(eq(users.id, userId));
      logger.info({ userId }, "verification removed: new profile photo is a different face");
    }
  } catch (err) {
    logger.error({ err, userId }, "photo recheck failed");
  }
}
