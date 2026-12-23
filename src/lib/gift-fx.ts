import { eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { appSettings } from "../db/schema.js";
import { mediaUrl } from "../storage.js";
import { GIFTS } from "./gifts.js";

// Big gifts can play a video clip instead of the drawn animation: an MP4 with the picture on
// the left half and its transparency (white = solid) on the right half, so it plays over the
// live with everything behind it showing through. The clips' sound plays too. The list lives
// in app settings, so new art goes in without an app update. A gift with no clip keeps its
// drawn animation.

const giftIds = GIFTS.map((g) => g.id) as [string, ...string[]];
const clipSchema = z.object({
  /** A full https link, or a storage key (gifts/lion.mp4). */
  url: z.string().trim().min(1).max(500),
  /** side: picture left, transparency right. */
  layout: z.enum(["side"]).default("side"),
  /** Bumped when the file changes under the same link, so phones fetch it again. */
  version: z.number().int().min(1).default(1),
});
const fxSchema = z.partialRecord(z.enum(giftIds), clipSchema);
export type GiftFx = z.infer<typeof fxSchema>;

export async function getGiftFx(): Promise<GiftFx> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, "gift_fx"));
  return row ? fxSchema.parse(row.value) : {};
}

/** As the app gets it: links ready to download. */
export async function giftFxForApp() {
  const fx = await getGiftFx();
  return Object.fromEntries(
    Object.entries(fx).flatMap(([id, clip]) => (clip ? [[id, { ...clip, url: /^https?:\/\//.test(clip.url) ? clip.url : mediaUrl(clip.url) }]] : [])),
  );
}

/** Admins: GET the list, PUT a new one (the whole list). */
export function adminGiftFxRoutes() {
  const router = Router();
  router.get("/", async (_req, res) => {
    res.json({ fx: await getGiftFx() });
  });
  router.put("/", async (req, res) => {
    const value = fxSchema.parse(req.body?.fx ?? {});
    await db
      .insert(appSettings)
      .values({ key: "gift_fx", value })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: sql`now()` } });
    res.json({ fx: value });
  });
  return router;
}
