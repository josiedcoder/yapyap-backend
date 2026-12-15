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

/** Sends an event to a room. Never throws: a missed push is caught up on reconnect. */
export function publish(room: string, event: string, payload: unknown) {
  try {
    emitter ??= new Emitter(redis, { key: SOCKET_CHANNEL_KEY });
    emitter.to(room).emit(event, payload);
  } catch (err) {
    logger.warn({ err, room, event }, "couldn't publish a realtime event");
  }
}
