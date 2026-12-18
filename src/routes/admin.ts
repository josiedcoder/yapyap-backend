import { and, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../db/client.js";
import { accountHides, follows, users } from "../db/schema.js";
import { hidesOf, pairOf, requireAdmin } from "../lib/admin.js";
import { HttpError } from "../lib/errors.js";
import { notify } from "../lib/notify.js";
import { peopleByIds } from "../lib/views.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { findUser } from "./users.js";

/** Admin tools. Anyone who isn't an admin gets a 404. */
export function adminRoutes() {
  const router = Router();
  router.use(requireAuth, requireAdmin);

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
    await db.update(users).set({ verified, verifiedAt: null }).where(eq(users.id, user.id));
    if (verified && !user.verified) {
      void notify(
        { userId: user.id, actorId: null, kind: "account", text: "Your account is verified. You have a blue tick now, and you can host events in person.", target: { user: user.id } },
        { title: "You’re verified ✓", body: "You have a blue tick now, and you can host events in person." },
      );
    }
    res.json({ verified });
  });

  return router;
}
