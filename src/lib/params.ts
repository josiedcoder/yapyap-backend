import { z } from "zod";
import { notFound } from "./errors.js";

const uuid = z.uuid();

/** Ids that aren't UUIDs can't exist, so they get a 404 rather than a database error. */
export function parseId(value: unknown, what: string): string {
  const result = uuid.safeParse(value);
  if (!result.success) throw notFound(what);
  return result.data;
}

export function parseHandle(value: unknown): string {
  return String(value).toLowerCase();
}

export const handleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._]{3,30}$/, "Use 3 to 30 letters, numbers, dots or underscores")
  .refine((handle) => !/^[._]|[._]$/.test(handle), "Can't start or end with . or _")
  .refine((handle) => !RESERVED_HANDLES.has(handle), "That handle is reserved");

// Some are page names in the web app (/profile/favorites), the rest avoid confusion.
const RESERVED_HANDLES = new Set([
  "admin",
  "api",
  "edit",
  "favorites",
  "help",
  "me",
  "prices",
  "purchases",
  "settings",
  "spit",
  "subscriptions",
  "support",
]);

export const textBody = (max: number) =>
  z.object({ text: z.string().trim().min(1, "Can't be empty").max(max) });

/** ?limit=&before= for lists that page backwards in time. */
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .optional(),
});

/** The cursor for the next page, when this page came back full. */
export function nextBefore(items: { createdAt: Date }[], limit: number) {
  return items.length === limit ? items.at(-1)!.createdAt.toISOString() : null;
}

/** A two-letter country code, e.g. NG. */
export const countryCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Pick a country from the list");
