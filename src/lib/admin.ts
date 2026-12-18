import type { RequestHandler } from "express";
import { and, eq, or } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { accountHides, users } from "../db/schema.js";
import { HttpError } from "./errors.js";

const admins = () => new Set(config.ADMIN_EMAILS.map((e) => e.toLowerCase()));

/** Admins are the accounts whose email is in ADMIN_EMAILS. */
export function isAdminEmail(email: string | null | undefined) {
  return !!email && admins().has(email.toLowerCase());
}

export async function isAdmin(userId: string | undefined) {
  if (!userId || !config.ADMIN_EMAILS.length) return false;
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
  return isAdminEmail(u?.email);
}

/** Behind requireAuth: anyone else gets a plain 404, so the admin routes don't show. */
export const requireAdmin: RequestHandler = async (req, _res, next) => {
  if (!(await isAdmin(req.userId))) throw new HttpError(404, "not_found", "Not found");
  next();
};

export const pairOf = (x: string, y: string) => (x < y ? { aId: x, bId: y } : { aId: y, bId: x });

/** Whether an admin hid these two accounts from each other. */
export async function hiddenPair(x: string, y: string) {
  const { aId, bId } = pairOf(x, y);
  const [row] = await db
    .select({ a: accountHides.aId })
    .from(accountHides)
    .where(and(eq(accountHides.aId, aId), eq(accountHides.bId, bId)));
  return !!row;
}

/** Everyone an admin hid this person from. */
export async function hidesOf(userId: string) {
  const rows = await db
    .select({ a: accountHides.aId, b: accountHides.bId, at: accountHides.createdAt })
    .from(accountHides)
    .where(or(eq(accountHides.aId, userId), eq(accountHides.bId, userId)));
  return rows.map((r) => ({ id: r.a === userId ? r.b : r.a, at: r.at }));
}
