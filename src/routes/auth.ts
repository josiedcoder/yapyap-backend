import bcrypt from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import { Router } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { HttpError } from "../lib/errors.js";
import { freeHandle, meView } from "../lib/me.js";
import { issueTokens, revokeRefreshToken, rotateTokens } from "../lib/tokens.js";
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
