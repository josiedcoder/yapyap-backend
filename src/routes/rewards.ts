import { Router } from "express";
import { z } from "zod";
import { checkIn, claimTask, rewardsView, setTimezone } from "../lib/tasks.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";

/** Daily rewards: the check-in, the tasks, the level. Signed-in people only. */
export function rewardRoutes() {
  const router = Router();
  router.use(requireAuth);

  // ?tz=Africa/Lagos keeps their time zone, so their days end at their midnight.
  router.get("/", async (req, res) => {
    const me = currentUserId(req);
    await setTimezone(me, req.query.tz);
    res.json(await rewardsView(me));
  });

  router.post("/check-in", async (req, res) => {
    const me = currentUserId(req);
    const done = await checkIn(me, req.get("x-device-id"));
    res.status(201).json({ ...done, rewards: await rewardsView(me) });
  });

  router.post("/tasks/:task/claim", async (req, res) => {
    const me = currentUserId(req);
    const task = z.string().max(20).parse(req.params.task);
    const done = await claimTask(me, task, req.get("x-device-id"));
    res.status(201).json({ ...done, rewards: await rewardsView(me) });
  });

  return router;
}
