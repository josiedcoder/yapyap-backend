import { sql } from "drizzle-orm";
import { createApp } from "./app.js";
import { config } from "./config.js";
import { db, pool } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { syncMediaToBucket } from "./lib/media-sync.js";
import { startDemo } from "./lib/demo.js";
import { supportUserId } from "./lib/support.js";
import { MATCH_NAMES, onMatchMoved, startMatchClock } from "./lib/matches.js";
import { startNudges, turnNudge } from "./lib/nudges.js";
import { startEventReminders } from "./routes/events.js";
import { startLiveSweep } from "./routes/lives.js";
import { startPkTicker } from "./routes/pk.js";
import { logger } from "./logger.js";
import { attachRealtime } from "./realtime/server.js";
import { redis } from "./redis.js";

// Fail at startup, not on the first request, if either store is unreachable.
await redis.connect();
await db.execute(sql`select 1`);
// Deploys bring their migrations along; running them here keeps the schema in step.
if (config.NODE_ENV === "production") await runMigrations();
// The YapLive Support account that support chats are with.
await supportUserId().catch((err) => logger.error({ err }, "couldn't set up the support account"));

const server = createApp().listen(config.PORT, (err) => {
  if (err) {
    logger.fatal({ err }, "could not start the server");
    process.exit(1);
  }
  logger.info(`yapyap api listening on http://localhost:${config.PORT} (WebSockets too)`);
});
const realtime = await attachRealtime(server);
const stopSweep = startLiveSweep();
const stopReminders = startEventReminders();
const stopDemo = startDemo(realtime.io as never);
// Plays overdue turns in online games and retires unanswered requests.
onMatchMoved((m) => void turnNudge(m, MATCH_NAMES[m.game]));
startMatchClock();
startNudges();
const stopPk = startPkTicker(realtime.io as never);
if (config.MEDIA_SYNC_TO_S3) void syncMediaToBucket().catch((err) => logger.error({ err }, "media sync failed"));

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info(`${signal} received, shutting down`);
  // Give in-flight requests a moment, then go regardless.
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  server.closeIdleConnections();
  stopSweep();
  stopReminders();
  stopDemo();
  stopPk();
  // Closing the socket server disconnects everyone and closes the HTTP server too.
  await realtime.close();
  await Promise.allSettled([redis.close(), pool.end()]);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
