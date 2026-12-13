import type { Request, RequestHandler } from "express";
import { HttpError } from "../lib/errors.js";
import { verifyAccessToken } from "../lib/tokens.js";

declare global {
  namespace Express {
    interface Request {
      /** Set when the request carries a valid access token. */
      userId?: string;
    }
  }
}

/**
 * Reads a Bearer token if there is one. Public routes still work without it; they
 * just leave out the viewer's own state (liked, subscribed and so on).
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.get("authorization");
  if (header) {
    const [scheme, token] = header.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) {
      throw new HttpError(401, "invalid_token", "Expected an Authorization: Bearer token");
    }
    req.userId = await verifyAccessToken(token);
  }
  next();
};

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.userId) throw new HttpError(401, "unauthenticated", "Sign in to do this");
  next();
};

/** The signed-in user's id, inside a route behind requireAuth. */
export function currentUserId(req: Request): string {
  if (!req.userId) throw new HttpError(401, "unauthenticated", "Sign in to do this");
  return req.userId;
}
