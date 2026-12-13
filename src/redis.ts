import { createClient } from "redis";
import { config } from "./config.js";
import { logger } from "./logger.js";

export const redis = createClient({
  url: config.REDIS_URL,
  socket: {
    connectTimeout: 10_000,
    reconnectStrategy: (retries) => Math.min(retries * 200, 5_000),
  },
});

redis.on("error", (err) => logger.error({ err }, "redis error"));

/** Builds a key under this app's prefix, for example key("session", hash). */
export function key(...parts: string[]) {
  return config.REDIS_PREFIX + parts.join(":");
}
