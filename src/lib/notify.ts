import { db } from "../db/client.js";
import { notifications } from "../db/schema.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";

type Notice = typeof notifications.$inferInsert;

/** Saves a notification and pings the person's devices. Never throws. */
export async function notify(notice: Notice | Notice[]) {
  const list = (Array.isArray(notice) ? notice : [notice]).filter((n) => n.userId !== n.actorId);
  if (!list.length) return;
  try {
    await db.insert(notifications).values(list);
    for (const n of list) publish(rooms.user(n.userId), "notification", { kind: n.kind, text: n.text });
  } catch (err) {
    logger.warn({ err }, "couldn't save a notification");
  }
}
