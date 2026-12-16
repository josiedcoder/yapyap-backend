import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { deleteObject, getObject } from "../storage.js";
import { HttpError } from "./errors.js";
import { facesIn, similarity, type Face } from "./face.js";

// Selfie verification, done automatically and free: two selfies from the front camera,
// one looking straight at it and one with the head turned to the side.
// - Each selfie holds one face, and the two are the same person.
// - The head really turns between them (a printed photo or a screen can't).
// - The straight selfie matches the face on their main profile photo.
// Pass, and they get the blue tick everywhere. The selfies are deleted straight after.

const STRAIGHT_MAX = 0.3; // radians of yaw, about 17°
const TURN_MIN = 0.3;
const SAME_PERSON = 0.5; // straight vs turned selfie (side views score lower; strangers reach ~0.45)
const MATCHES_PROFILE = 0.55;
const TRIES_PER_DAY = 5;

const fail = (code: string, message: string) => new HttpError(422, code, message);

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

export async function verifySelfies(userId: string, straightKey: string, turnedKey: string) {
  try {
    const tries = key("verify-tries", userId, new Date().toISOString().slice(0, 10));
    const n = await redis.incr(tries);
    if (n === 1) await redis.expire(tries, 86_400);
    if (n > TRIES_PER_DAY) throw new HttpError(429, "too_many_tries", "You’ve tried a few times today. Try again tomorrow.");

    const [u] = await db.select({ photo: users.photo, avatar: users.avatar }).from(users).where(eq(users.id, userId));
    const profile = [u?.photo, u?.avatar].filter((k): k is string => !!k);
    if (!profile.length) throw fail("no_profile_photo", "Add a profile photo that shows your face first.");

    const [straight, turned] = await Promise.all([facesOf(straightKey), facesOf(turnedKey)]);
    if (!straight?.length) throw fail("no_face", "We couldn’t see your face in the first selfie. Find good light and look at the camera.");
    if (straight.length > 1) throw fail("many_faces", "Only you should be in the selfies.");
    if (!turned?.length) throw fail("no_face_turned", "We couldn’t see your face in the second selfie. Turn your head slowly so your face stays in view.");
    if (turned.length > 1) throw fail("many_faces", "Only you should be in the selfies.");
    const s = straight[0]!;
    const t = turned[0]!;
    if (Math.abs(s.yaw) > STRAIGHT_MAX) throw fail("not_straight", "In the first selfie, look straight at the camera.");
    if (Math.abs(t.yaw) < TURN_MIN || Math.abs(t.yaw - s.yaw) < TURN_MIN) throw fail("not_turned", "In the second selfie, turn your head further to one side.");
    if ((await similarity(s, t)) < SAME_PERSON) throw fail("not_same", "The two selfies don’t look like the same person. Try again.");

    let profileFaces: Face[] = [];
    for (const value of profile) profileFaces = profileFaces.concat((await facesOf(value)) ?? []);
    if (!profileFaces.length) throw fail("no_profile_face", "We couldn’t find your face in your profile photo. Use a clear photo of your face as your main photo.");
    const score = await bestMatch(s, profileFaces);
    logger.info({ userId, score: Math.round(score * 100) / 100, yaw: [s.yaw, t.yaw].map((y) => Math.round(y * 100) / 100) }, "selfie verification");
    if (score < MATCHES_PROFILE) throw fail("not_profile", "Your selfie doesn’t match your profile photo. Use a clear photo of yourself as your main photo.");

    await db.update(users).set({ verified: true, verifiedAt: sql`now()` }).where(eq(users.id, userId));
    return { verified: true };
  } finally {
    // Never kept.
    await Promise.allSettled([deleteObject(straightKey), deleteObject(turnedKey)]);
  }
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
