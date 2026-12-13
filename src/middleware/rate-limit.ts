import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { config } from "../config.js";
import { key, redis } from "../redis.js";

// Counts live in Redis so limits hold across several API processes.
// The stores load their scripts on creation, so Redis must be connected first.

function store(name: string) {
  return new RedisStore({
    sendCommand: (...args: string[]) => redis.sendCommand(args),
    prefix: key("rl", name) + ":",
  });
}

const shared = {
  standardHeaders: "draft-8",
  legacyHeaders: false,
  // If Redis is down, let requests through rather than failing every one of them.
  passOnStoreError: true,
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json({
      error: { code: "rate_limited", message: "Too many requests, try again shortly" },
    });
  },
} satisfies Parameters<typeof rateLimit>[0];

export function apiLimiter() {
  return rateLimit({
    ...shared,
    windowMs: 60_000,
    limit: config.RATE_LIMIT_MAX,
    store: store("api"),
  });
}

/** Slows down password guessing on sign-in, sign-up and refresh. */
export function authLimiter() {
  return rateLimit({
    ...shared,
    windowMs: 15 * 60_000,
    limit: config.AUTH_RATE_LIMIT_MAX,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
    store: store("auth"),
  });
}
