import { logger } from "../logger.js";
import { key, redis } from "../redis.js";

/**
 * True for exactly one API server per tick: the first to claim this tick's Redis key. With
 * several servers, timers (ending PK battles, sample chatter, sweeps) then run once, not once
 * per server. If Redis is down it says yes, so a single server keeps working.
 */
export async function isLeader(name: string, everyMs: number) {
  try {
    const slot = Math.floor(Date.now() / everyMs);
    return (await redis.set(key("tick", name, String(slot)), "1", { NX: true, PX: everyMs * 2 })) === "OK";
  } catch (err) {
    logger.warn({ err, name }, "couldn't claim a timer tick");
    return true;
  }
}
