import { placeCount } from "./lib/places.js";
import { posix } from "node:path";
import cors from "cors";
import { sql } from "drizzle-orm";
import express, { Router } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { config } from "./config.js";
import { db } from "./db/client.js";
import { logger } from "./logger.js";
import { reqStats } from "./lib/req-stats.js";
import { authenticate } from "./middleware/auth.js";
import { errorHandler, notFoundHandler } from "./middleware/errors.js";
import { apiLimiter } from "./middleware/rate-limit.js";
import { redis } from "./redis.js";
import { diskPath, MEDIA_ROOT, readPrivateToken, readUploadToken, saveUpload, SEED_ROOT } from "./storage.js";
import { authRoutes } from "./routes/auth.js";
import { conversationRoutes } from "./routes/conversations.js";
import { supportRoutes } from "./routes/support.js";
import { eventRoutes } from "./routes/events.js";
import { houseRoutes } from "./routes/houses.js";
import { liveRoutes } from "./routes/lives.js";
import { pkRoutes } from "./routes/pk.js";
import { appRoutes, badgeRoutes, notificationRoutes, searchRoutes, ticketRoutes } from "./routes/misc.js";
import { discoverRoutes, storyRoutes } from "./routes/stories.js";
import { meRoutes, reportRoutes, userRoutes } from "./routes/users.js";
import { rewardRoutes } from "./routes/rewards.js";
import { catalogRoutes, purchaseRoutes, rankingRoutes, uploadRoutes, walletRoutes } from "./routes/wallet.js";
import { gameRoutes } from "./routes/games.js";
import { adminRoutes } from "./routes/admin.js";
import { matchLinkPage } from "./routes/match-link.js";

/** Builds the app. Connect Redis first: the rate limiters load their scripts here. */
export function createApp() {
  const app = express();
  app.set("trust proxy", config.TRUST_PROXY);

  // Counts each request's database queries for its log line.
  app.use((_req, _res, next) => reqStats.run({ queries: 0, dbMs: 0 }, next));
  app.use(
    pinoHttp({
      logger,
      autoLogging: { ignore: (req) => req.url === "/health" },
      // One line per request; headers stay out of the logs.
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, url: req.originalUrl ?? req.url }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? "error" : "info"),
      // Routers rewrite req.url, so use the original.
      customSuccessMessage: (req, res, ms) => {
        const s = reqStats.getStore();
        const dbPart = s?.queries ? ` · db ${s.queries}q ${Math.round(s.dbMs)}ms` : "";
        return `${req.method} ${(req as express.Request).originalUrl} ${res.statusCode} ${Math.round(ms)}ms${dbPart}`;
      },
    }),
  );
  // Media files and uploads (disk storage). Before helmet, so pictures load anywhere.
  const mediaHeaders = { maxAge: "7d", immutable: true, setHeaders: (res: express.Response) => res.set({ "Cross-Origin-Resource-Policy": "cross-origin", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" }) };
  app.use(`/media/${config.S3_PREFIX}seed`, express.static(SEED_ROOT, mediaHeaders));
  // ID documents are never public: only admins open them, through short-lived /private links.
  app.use("/media", (req, res, next) => {
    let path: string;
    try {
      path = posix.normalize(decodeURIComponent(req.path)).toLowerCase();
    } catch {
      return void res.status(400).end();
    }
    if (path.includes("/media/kyc")) return void res.status(404).end();
    next();
  });
  app.use("/media", express.static(MEDIA_ROOT, mediaHeaders));
  app.get("/private/:token", (req, res) => {
    const key = readPrivateToken(req.params.token);
    if (!key) return void res.status(403).json({ error: { code: "expired", message: "This link has expired" } });
    res.set({ "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "cross-origin", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Referrer-Policy": "no-referrer" });
    res.sendFile(diskPath(key), (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });
  app.put("/upload/:token", async (req, res) => {
    const upload = readUploadToken(req.params.token);
    if (!upload) return void res.status(403).json({ error: { code: "bad_upload", message: "This upload link has expired" } });
    if (req.get("content-type") !== upload.contentType) {
      return void res.status(400).json({ error: { code: "bad_type", message: "Wrong file type" } });
    }
    try {
      await saveUpload(upload.key, req, upload.size);
      res.status(200).json({ ok: true });
    } catch {
      res.status(400).json({ error: { code: "upload_failed", message: "The upload didn't complete" } });
    }
  });
  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGINS.length ? config.CORS_ORIGINS : true, maxAge: 600 }));
  app.use(express.json({ limit: "200kb" }));

  app.get("/health", async (_req, res) => {
    const [postgres, cache] = await Promise.allSettled([
      db.execute(sql`select 1`),
      redis.ping(),
    ]);
    const ok = postgres.status === "fulfilled" && cache.status === "fulfilled";
    res.status(ok ? 200 : 503).json({
      status: ok ? "ok" : "degraded",
      postgres: postgres.status === "fulfilled" ? "ok" : "down",
      redis: cache.status === "fulfilled" ? "ok" : "down",
      places: placeCount(),
    });
  });

  // Invite links for online games: https so chat apps make them tappable.
  app.get("/m/:id", (req, res, next) => void matchLinkPage(req, res).catch(next));

  const v1 = Router();
  v1.use("/app", appRoutes());
  v1.use("/auth", authRoutes());
  v1.use("/me", meRoutes());
  v1.use("/users", userRoutes());
  v1.use("/admin", adminRoutes());
  v1.use("/reports", reportRoutes());
  v1.use("/lives", liveRoutes());
  v1.use("/pk", pkRoutes());
  v1.use("/stories", storyRoutes());
  v1.use("/discover", discoverRoutes());
  v1.use("/events", eventRoutes());
  v1.use("/tickets", ticketRoutes());
  v1.use("/houses", houseRoutes());
  v1.use("/conversations", conversationRoutes());
  v1.use("/support", supportRoutes());
  v1.use("/notifications", notificationRoutes());
  v1.use("/badges", badgeRoutes());
  v1.use("/search", searchRoutes());
  v1.use("/wallet", walletRoutes());
  v1.use("/rewards", rewardRoutes());
  v1.use("/catalog", catalogRoutes());
  v1.use("/rankings", rankingRoutes());
  v1.use("/games", gameRoutes());
  v1.use("/uploads", uploadRoutes());
  // RevenueCat's webhook carries its own Authorization header, not a sign-in token.
  app.use("/v1/purchases", purchaseRoutes());
  app.use("/v1", apiLimiter(), authenticate, v1);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
