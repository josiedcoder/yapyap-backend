import bcrypt from "bcryptjs";
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Router } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { HttpError } from "../lib/errors.js";
import { freeHandle, meView } from "../lib/me.js";
import { issueTokens, revokeAllSessions, revokeRefreshToken, rotateTokens } from "../lib/tokens.js";
import { emailOn, resetEmail, sendEmail } from "../lib/email.js";
import { key, redis } from "../redis.js";
import { authLimiter } from "../middleware/rate-limit.js";

// Signing up: email and password, Sign in with Apple, or Google. Either way the answer
// is the person and a token pair; `isNew` sends the app to the profile step.

const appleKeys = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));
const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

const email = z.string().trim().toLowerCase().email("Enter a valid email address").max(200);
const password = z.string().min(8, "Use at least 8 characters").max(200);
const name = z.string().trim().min(1, "Enter your name").max(60);

async function signedIn(userId: string, isNew: boolean) {
  return { user: await meView(userId), tokens: await issueTokens(userId), isNew };
}

async function createUser(values: Partial<typeof users.$inferInsert> & { name: string }) {
  const [user] = await db
    .insert(users)
    .values({ handle: await freeHandle(values.name), ...values })
    .returning({ id: users.id });
  return user!.id;
}

// Password reset: a six-digit code by email, good for 15 minutes and five tries.
const RESET_TTL_MS = 15 * 60_000;
const RESET_TRIES = 5;
const resetKey = (userId: string) => key("pwreset", userId);
const hashCode = (userId: string, code: string) => createHash("sha256").update(`${userId}:${code}`).digest();

export function authRoutes() {
  const router = Router();
  router.use(authLimiter());

  router.post("/register", async (req, res) => {
    const body = z.object({ email, password, name }).parse(req.body);
    const [taken] = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${body.email}`);
    if (taken) throw new HttpError(409, "email_taken", "That email already has an account. Sign in instead.");
    const passwordHash = await bcrypt.hash(body.password, config.BCRYPT_COST);
    const id = await createUser({ name: body.name, email: body.email, passwordHash });
    res.status(201).json(await signedIn(id, true));
  });

  router.post("/login", async (req, res) => {
    const body = z.object({ email, password: z.string().min(1) }).parse(req.body);
    const [user] = await db.select().from(users).where(sql`lower(${users.email}) = ${body.email}`);
    if (!user?.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash))) {
      throw new HttpError(401, "wrong_password", "That email and password don't match");
    }
    res.json(await signedIn(user.id, !user.profileDone));
  });

  /** Sends a reset code. The answer is the same whether or not the email has an account. */
  router.post("/password/forgot", async (req, res) => {
    const body = z.object({ email }).parse(req.body);
    if (!emailOn()) throw new HttpError(503, "email_off", "Resetting by email isn't available yet. Try again soon.");
    // One email a minute per address, however often the button is pressed.
    const throttle = key("pwreset-sent", createHash("sha256").update(body.email).digest("base64url"));
    if ((await redis.set(throttle, "1", { NX: true, PX: 60_000 })) === null) return void res.json({ ok: true, wait: 60 });
    const [user] = await db.select({ id: users.id, name: users.name }).from(users).where(sql`lower(${users.email}) = ${body.email}`);
    if (user) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      await redis.set(resetKey(user.id), JSON.stringify({ hash: hashCode(user.id, code).toString("base64"), tries: 0 }), { PX: RESET_TTL_MS });
      try {
        await sendEmail({ to: body.email, ...resetEmail(user.name, code) });
      } catch (err) {
        await redis.del(throttle);
        throw err;
      }
    }
    res.json({ ok: true, wait: 60 });
  });

  /** Checks the code, sets the new password, signs out every other phone and signs this one in. */
  router.post("/password/reset", async (req, res) => {
    const body = z.object({ email, code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code"), password }).parse(req.body);
    const [user] = await db.select({ id: users.id, profileDone: users.profileDone }).from(users).where(sql`lower(${users.email}) = ${body.email}`);
    const saved = user ? await redis.get(resetKey(user.id)) : null;
    if (!user || !saved) throw new HttpError(400, "code_expired", "That code has expired. Ask for a new one.");
    const record = JSON.parse(saved) as { hash: string; tries: number };
    const given = hashCode(user.id, body.code);
    if (!timingSafeEqual(given, Buffer.from(record.hash, "base64"))) {
      record.tries += 1;
      if (record.tries >= RESET_TRIES) await redis.del(resetKey(user.id));
      else await redis.set(resetKey(user.id), JSON.stringify(record), { KEEPTTL: true });
      throw new HttpError(400, "wrong_code", record.tries >= RESET_TRIES ? "Too many tries. Ask for a new code." : "That code isn't right. Check the email and try again.");
    }
    await redis.del(resetKey(user.id));
    await db.update(users).set({ passwordHash: await bcrypt.hash(body.password, config.BCRYPT_COST) }).where(eq(users.id, user.id));
    await revokeAllSessions(user.id);
    res.json(await signedIn(user.id, !user.profileDone));
  });

  router.post("/apple", async (req, res) => {
    const body = z
      .object({ identityToken: z.string().min(10), name: z.string().trim().max(60).nullish() })
      .parse(req.body);
    if (!config.APPLE_BUNDLE_IDS.length) throw new HttpError(503, "apple_off", "Sign in with Apple isn't set up yet");
    let payload;
    try {
      ({ payload } = await jwtVerify(body.identityToken, appleKeys, {
        issuer: "https://appleid.apple.com",
        audience: config.APPLE_BUNDLE_IDS,
      }));
    } catch {
      throw new HttpError(401, "apple_failed", "Apple couldn't confirm it's you. Try again.");
    }
    const sub = String(payload.sub);
    // Only an email the provider has confirmed can join an existing account with that email.
    const confirmed = payload.email_verified === true || payload.email_verified === "true";
    const mail = typeof payload.email === "string" && confirmed ? payload.email.toLowerCase() : null;
    const [existing] = await db.select().from(users).where(eq(users.appleSub, sub));
    if (existing) return void res.json(await signedIn(existing.id, !existing.profileDone));
    // Same email as an existing account: link them.
    if (mail) {
      const [byEmail] = await db.select().from(users).where(sql`lower(${users.email}) = ${mail}`);
      if (byEmail) {
        await db.update(users).set({ appleSub: sub }).where(eq(users.id, byEmail.id));
        return void res.json(await signedIn(byEmail.id, !byEmail.profileDone));
      }
    }
    const id = await createUser({ name: body.name || mail?.split("@")[0] || "Yapper", email: mail, appleSub: sub });
    res.status(201).json(await signedIn(id, true));
  });

  router.post("/google", async (req, res) => {
    const body = z.object({ idToken: z.string().min(10) }).parse(req.body);
    if (!config.GOOGLE_CLIENT_IDS.length) throw new HttpError(503, "google_off", "Sign in with Google isn't set up yet");
    let payload;
    try {
      ({ payload } = await jwtVerify(body.idToken, googleKeys, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: config.GOOGLE_CLIENT_IDS,
      }));
    } catch {
      throw new HttpError(401, "google_failed", "Google couldn't confirm it's you. Try again.");
    }
    const sub = String(payload.sub);
    // Only an email the provider has confirmed can join an existing account with that email.
    const confirmed = payload.email_verified === true || payload.email_verified === "true";
    const mail = typeof payload.email === "string" && confirmed ? payload.email.toLowerCase() : null;
    const [existing] = await db.select().from(users).where(eq(users.googleSub, sub));
    if (existing) return void res.json(await signedIn(existing.id, !existing.profileDone));
    if (mail) {
      const [byEmail] = await db.select().from(users).where(sql`lower(${users.email}) = ${mail}`);
      if (byEmail) {
        await db.update(users).set({ googleSub: sub }).where(eq(users.id, byEmail.id));
        return void res.json(await signedIn(byEmail.id, !byEmail.profileDone));
      }
    }
    const id = await createUser({
      name: typeof payload.name === "string" ? payload.name : (mail?.split("@")[0] ?? "Yapper"),
      email: mail,
      googleSub: sub,
      avatar: typeof payload.picture === "string" ? payload.picture : null,
    });
    res.status(201).json(await signedIn(id, true));
  });

  router.post("/refresh", async (req, res) => {
    const { refreshToken } = z.object({ refreshToken: z.string().min(1) }).parse(req.body);
    const { userId: _userId, ...tokens } = await rotateTokens(refreshToken);
    res.json({ tokens });
  });

  router.post("/logout", async (req, res) => {
    const { refreshToken } = z.object({ refreshToken: z.string().min(1) }).parse(req.body);
    await revokeRefreshToken(refreshToken);
    res.status(204).end();
  });

  return router;
}
