import { createHash, randomBytes } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { config } from "../config.js";
import { key, redis } from "../redis.js";
import { HttpError } from "./errors.js";

// Access tokens are short-lived JWTs checked without a database call.
// Refresh tokens are random strings; Redis holds a hash of each one, so a leaked
// Redis dump can't be replayed. Every refresh issues a new refresh token, and the
// old one stops working after a short grace period.

const secret = new TextEncoder().encode(config.JWT_SECRET);
const ISSUER = "yapyap-api";
const AUDIENCE = "yapyap";
const accessTtlSeconds = config.ACCESS_TOKEN_TTL_MINUTES * 60;
const refreshTtlSeconds = config.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60;

export type Tokens = {
  tokenType: "Bearer";
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  refreshToken: string;
};

function signAccessToken(userId: string) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${accessTtlSeconds}s`)
    .sign(secret);
}

/** Returns the user id, or throws a 401. */
export async function verifyAccessToken(token: string): Promise<string> {
  try {
    const { payload } = await jwtVerify(token, secret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
    });
    if (payload.sub) return payload.sub;
  } catch {
    // Expired, tampered or malformed: all get the same answer.
  }
  throw new HttpError(401, "invalid_token", "Access token is invalid or expired");
}

function sessionKey(refreshToken: string) {
  return key("session", createHash("sha256").update(refreshToken).digest("base64url"));
}

/** Each person's sessions, so a password reset can sign every phone out. */
const sessionsOf = (userId: string) => key("sessions", userId);

async function createSession(userId: string) {
  const refreshToken = randomBytes(32).toString("base64url");
  await redis.sAdd(sessionsOf(userId), sessionKey(refreshToken));
  await redis.expire(sessionsOf(userId), refreshTtlSeconds);
  await redis.set(sessionKey(refreshToken), userId, {
    expiration: { type: "EX", value: refreshTtlSeconds },
  });
  return refreshToken;
}

export async function issueTokens(userId: string): Promise<Tokens> {
  const [accessToken, refreshToken] = await Promise.all([
    signAccessToken(userId),
    createSession(userId),
  ]);
  return { tokenType: "Bearer", accessToken, expiresIn: accessTtlSeconds, refreshToken };
}

/** Swaps a refresh token for new tokens. The old one expires after the grace period. */
export async function rotateTokens(refreshToken: string): Promise<Tokens & { userId: string }> {
  const sessionKeyName = sessionKey(refreshToken);
  const grace = config.REFRESH_REUSE_GRACE_SECONDS;
  let userId: string | null;
  if (grace === 0) {
    userId = await redis.getDel(sessionKeyName);
  } else {
    userId = await redis.get(sessionKeyName);
    // LT only ever shortens the expiry, so reusing the token can't extend it.
    if (userId) await redis.expire(sessionKeyName, grace, "LT");
  }
  if (!userId) {
    throw new HttpError(401, "invalid_refresh_token", "Refresh token is invalid or expired");
  }
  await redis.sRem(sessionsOf(userId), sessionKeyName);
  return { userId, ...(await issueTokens(userId)) };
}

export async function revokeRefreshToken(refreshToken: string) {
  const name = sessionKey(refreshToken);
  const userId = await redis.getDel(name);
  if (userId) await redis.sRem(sessionsOf(userId), name);
}

/** Signs the person out everywhere (sessions made before this list existed aren't in it). */
export async function revokeAllSessions(userId: string) {
  const keys = await redis.sMembers(sessionsOf(userId));
  if (keys.length) await redis.del(keys);
  await redis.del(sessionsOf(userId));
}
