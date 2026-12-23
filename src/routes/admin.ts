import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { accountHides, conversations, follows, users, verificationRequests } from "../db/schema.js";
import { hidesOf, pairOf, requireAdmin } from "../lib/admin.js";
import { HttpError } from "../lib/errors.js";
import { decideVerification, grantTick } from "../lib/verify.js";
import { privateUrl } from "../storage.js";
import { galleryOf, peopleByIds } from "../lib/views.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { findUser } from "./users.js";
import { adminContactRoutes, adminSupportRoutes } from "./support.js";
import { adminGiftFxRoutes } from "../lib/gift-fx.js";
import { supportUserId } from "../lib/support.js";

/** Admin tools. Anyone who isn't an admin gets a 404. */
export function adminRoutes() {
  const router = Router();
  router.use(requireAuth, requireAdmin);
  router.use("/support", adminSupportRoutes());
  router.use("/contact", adminContactRoutes());
  router.use("/gift-fx", adminGiftFxRoutes());

  /** The accounts this person is hidden from. */
  router.get("/users/:id/hides", async (req, res) => {
    const user = await findUser(req.params.id);
    const rows = await hidesOf(user.id);
    const people = await peopleByIds(rows.map((r) => r.id));
    res.json({ people: rows.filter((r) => people.has(r.id)).map((r) => people.get(r.id)!) });
  });

  /** Hide two accounts from each other. Follows between them go, as with a block. */
  router.post("/users/:id/hides", async (req, res) => {
    const user = await findUser(req.params.id);
    const { userId } = z.object({ userId: z.string().min(1).max(60) }).parse(req.body);
    const other = await findUser(userId);
    if (other.id === user.id) throw new HttpError(400, "self", "Pick a different account");
    await db.insert(accountHides).values({ ...pairOf(user.id, other.id), createdBy: currentUserId(req) }).onConflictDoNothing();
    await db
      .delete(follows)
      .where(sql`(${follows.followerId} = ${user.id} and ${follows.followeeId} = ${other.id}) or (${follows.followerId} = ${other.id} and ${follows.followeeId} = ${user.id})`);
    res.json({ hidden: true });
  });

  router.delete("/users/:id/hides/:other", async (req, res) => {
    const user = await findUser(req.params.id);
    const other = await findUser(req.params.other);
    const { aId, bId } = pairOf(user.id, other.id);
    await db.delete(accountHides).where(and(eq(accountHides.aId, aId), eq(accountHides.bId, bId)));
    res.json({ hidden: false });
  });

  /**
   * Give or take away the blue tick. A tick given here has no selfie time, so a new profile
   * photo doesn't take it away (that check is only for selfie ticks). The person hears about
   * a new tick in their notifications and on their phone.
   */
  router.post("/users/:id/verified", async (req, res) => {
    const user = await findUser(req.params.id);
    const { verified } = z.object({ verified: z.boolean() }).parse(req.body);
    if (verified) await grantTick(user.id, currentUserId(req));
    else await db.update(users).set({ verified: false, verifiedAt: null }).where(eq(users.id, user.id));
    res.json({ verified });
  });

  /** Numbers for the Admin tab. */
  router.get("/summary", async (_req, res) => {
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(verificationRequests).where(eq(verificationRequests.status, "pending"));
    const sid = await supportUserId();
    const [support] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(conversations)
      .where(and(sql`(${conversations.aId} = ${sid} or ${conversations.bId} = ${sid})`, eq(conversations.supportStatus, "open")));
    res.json({ pendingVerifications: row?.n ?? 0, openSupport: support?.n ?? 0 });
  });

  /** Blue tick requests: waiting ones oldest first, decided ones newest first. */
  router.get("/verifications", async (req, res) => {
    const status = z.enum(["pending", "approved", "rejected"]).default("pending").parse(req.query.status);
    const rows = await db
      .select()
      .from(verificationRequests)
      .where(eq(verificationRequests.status, status))
      .orderBy(status === "pending" ? asc(verificationRequests.createdAt) : desc(verificationRequests.reviewedAt))
      .limit(100);
    const people = await peopleByIds(rows.flatMap((r) => [r.userId, r.reviewedBy ?? ""]));
    res.json({
      requests: rows
        .filter((r) => people.has(r.userId))
        .map((r) => ({
          id: r.id,
          person: people.get(r.userId)!,
          status: r.status,
          idType: r.idType,
          note: r.note,
          createdAt: r.createdAt.toISOString(),
          reviewedAt: r.reviewedAt?.toISOString() ?? null,
          reviewedBy: r.reviewedBy ? (people.get(r.reviewedBy)?.name ?? null) : null,
        })),
    });
  });

  /** One request, with short-lived private links to the video and the ID, and their profile photos to compare. */
  router.get("/verifications/:id", async (req, res) => {
    const [row] = await db.select().from(verificationRequests).where(eq(verificationRequests.id, String(req.params.id)));
    if (!row) throw new HttpError(404, "not_found", "Not found");
    const user = await findUser(row.userId);
    const [people, [earlier]] = await Promise.all([
      peopleByIds([row.userId, row.reviewedBy ?? ""]),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(verificationRequests)
        .where(and(eq(verificationRequests.userId, row.userId), sql`${verificationRequests.id} <> ${row.id}`)),
    ]);
    res.json({
      id: row.id,
      person: people.get(row.userId),
      status: row.status,
      idType: row.idType,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
      reviewedAt: row.reviewedAt?.toISOString() ?? null,
      reviewedBy: row.reviewedBy ? (people.get(row.reviewedBy)?.name ?? null) : null,
      video: row.video ? privateUrl(row.video) : null,
      idPhoto: row.idPhoto ? privateUrl(row.idPhoto) : null,
      photos: galleryOf(user).filter((g) => !g.video).map((g) => g.url),
      earlierRequests: earlier?.n ?? 0,
      joined: user.createdAt.toISOString(),
    });
  });

  router.post("/verifications/:id/approve", async (req, res) => {
    await decideVerification(String(req.params.id), currentUserId(req), true);
    res.json({ status: "approved" });
  });

  router.post("/verifications/:id/reject", async (req, res) => {
    const { note } = z.object({ note: z.string().trim().min(1).max(200) }).parse(req.body);
    await decideVerification(String(req.params.id), currentUserId(req), false, note);
    res.json({ status: "rejected" });
  });

  return router;
}
