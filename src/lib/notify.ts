import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { notifications, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { publish, rooms } from "../realtime/publish.js";
import { sendPush, type PushCategory, type PushMessage } from "./push.js";

type Notice = typeof notifications.$inferInsert;

/** Which Settings switch silences a kind of notification on the phone. */
const CATEGORY: Record<Notice["kind"], PushCategory> = {
  live: "lives",
  game: "lives",
  follow: "follows",
  visit: "follows",
  gift: "gifts",
  event: "events",
  house: "houses",
  message: "messages",
  mention: "messages",
  account: "highlights",
};

/** The phone's version of a notice. Without one, it reads "{name} {text}" under "YapLive". */
export type PushText = Partial<Omit<PushMessage, "category">> & { category?: PushCategory };

async function actorName(id: string | null | undefined) {
  if (!id) return null;
  const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, id));
  return row?.name ?? null;
}

/**
 * Saves a notification for the bell, pings the person's open app, and pushes it to their
 * phones (unless they muted its category). Never throws.
 */
export async function notify(notice: Notice | Notice[], push?: PushText | false) {
  const list = (Array.isArray(notice) ? notice : [notice]).filter((n) => n.userId !== n.actorId);
  if (!list.length) return;
  try {
    await db.insert(notifications).values(list);
    for (const n of list) publish(rooms.user(n.userId), "notification", { kind: n.kind, text: n.text });
  } catch (err) {
    logger.warn({ err }, "couldn't save a notification");
    return;
  }
  if (push === false) return;
  const first = list[0]!;
  const name = push?.title && push.body ? null : await actorName(first.actorId);
  await sendPush(
    list.map((n) => n.userId),
    {
      title: push?.title ?? "YapLive",
      body: push?.body ?? (name ? `${name} ${first.text}` : first.text),
      category: push?.category ?? CATEGORY[first.kind],
      target: push?.target ?? (first.target as Record<string, string> | null | undefined) ?? null,
      from: push?.from ?? first.actorId,
      image: push?.image ?? first.image ?? null,
      group: push?.group,
    },
  );
}

/** A push with no bell entry: chat messages and stage invites, which have their own places in the app. */
export async function pushOnly(userId: string, message: PushMessage) {
  await sendPush([userId], message);
}
