import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { bucketClient, MEDIA_ROOT, SEED_ROOT } from "../storage.js";

// Moving from disk to the bucket: copies every file on this server's media disk (and the
// sample media that ships with the app) into the bucket, skipping what's already there.
// Runs in the background at start-up while MEDIA_SYNC_TO_S3=1, so it can run once before
// STORAGE_DRIVER switches to s3 and again after, to catch uploads made in between. Disk files
// stay put, so links handed out before the switch keep working.

const TYPES: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".heic": "image/heic", ".gif": "image/gif",
  ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".m4a": "audio/mp4", ".aac": "audio/aac", ".mp3": "audio/mpeg", ".webm": "audio/webm", ".ogg": "audio/ogg",
};
const AT_ONCE = 8;

async function* files(root: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const path = join(root, e.name);
    if (e.isDirectory()) yield* files(path);
    // Half-written uploads end in .part.
    else if (e.isFile() && !e.name.endsWith(".part") && !e.name.startsWith(".")) yield path;
  }
}

export async function syncMediaToBucket() {
  const s3 = bucketClient();
  if (!s3) return void logger.warn("media sync: no bucket set up");
  const bucket = config.S3_BUCKET;
  const started = Date.now();
  const tally = { copied: 0, there: 0, failed: 0, bytes: 0 };
  const copy = async (path: string, key: string) => {
    try {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        tally.there++;
        return;
      } catch (err) {
        if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw err;
      }
      const { size } = await stat(path);
      await s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: createReadStream(path), ContentLength: size, ContentType: TYPES[extname(path).toLowerCase()] ?? "application/octet-stream" }),
      );
      tally.copied++;
      tally.bytes += size;
      if (tally.copied % 200 === 0) logger.info({ ...tally }, "media sync: copying");
    } catch (err) {
      tally.failed++;
      logger.warn({ err, key }, "media sync: couldn't copy a file");
    }
  };
  const sources: [string, (rel: string) => string][] = [
    // Uploads sit on disk under their full key (yapyap/media/...).
    [MEDIA_ROOT, (rel) => rel],
    // Sample media ships in the image; its keys are yapyap/seed/...
    [SEED_ROOT, (rel) => `${config.S3_PREFIX}seed/${rel}`],
  ];
  for (const [root, keyOf] of sources) {
    const running = new Set<Promise<void>>();
    for await (const path of files(root)) {
      const key = keyOf(relative(root, path).split("\\").join("/"));
      const job = copy(path, key).finally(() => running.delete(job));
      running.add(job);
      if (running.size >= AT_ONCE) await Promise.race(running);
    }
    await Promise.all(running);
  }
  logger.info({ ...tally, mb: Math.round(tally.bytes / 1048576), seconds: Math.round((Date.now() - started) / 1000) }, "media sync: done");
}
