import { Emitter } from "@socket.io/redis-emitter";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";

// The routes announce what happened by publishing to Redis; whichever process runs the
// socket server (this one today, its own later) delivers it. Routes never need the
// socket server itself. Publish only after the change is committed.

/** Shared with the socket server's Redis adapter, so both use the same channels. */
export const SOCKET_CHANNEL_KEY = `${config.REDIS_PREFIX}socket.io`;

export const rooms = {
  /** Every connection of one user. */
  user: (userId: string) => `user:${userId}`,
  /** Everyone in one live: chat, gifts, stage and viewer counts. */
  live: (liveId: string) => `live:${liveId}`,
  /** Everyone with a house's chat open. */
  house: (houseId: string) => `house:${houseId}`,
};

/** How many connections a user has open right now (any server). Above 0 means YapLive is open somewhere. */
export const onlineKey = (userId: string) => key("online", userId);

let emitter: Emitter | undefined;

// The emitter calls publish() without awaiting it, so a Redis connection dropping mid-send
// was an unhandled rejection, which stops the whole process. It only ever publishes, so
// hand it a client whose publish can't fail loudly.
const safeClient = {
  publish: (channel: string, message: string | Buffer) =>
    redis.publish(channel, message).catch((err: unknown) => {
      logger.warn({ err, channel }, "couldn't publish a realtime event");
      return 0;
    }),
};

/** Sends an event to a room (or several at once). Never throws: a missed push is caught up on reconnect. */
export function publish(room: string | string[], event: string, payload: unknown) {
  try {
    emitter ??= new Emitter(safeClient, { key: SOCKET_CHANNEL_KEY });
    emitter.to(room).emit(event, payload);
  } catch (err) {
    logger.warn({ err, room, event }, "couldn't publish a realtime event");
  }
}
