import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "./config.js";

// Media columns store an object key ("yapyap/media/...", "yapyap/seed/...") or a full
// URL, which passes through unchanged. Two drivers:
// - disk: files under MEDIA_DIR on this server, served at PUBLIC_URL/media/<key>. Keys
//   hold random UUIDs, so links can't be guessed. Seed media comes from seed-media/.
// - s3: a private bucket; the app gets signed GET links and uploads with signed PUTs.

const disk = config.STORAGE_DRIVER === "disk";
export const MEDIA_ROOT = resolve(config.MEDIA_DIR);
export const SEED_ROOT = resolve(import.meta.dirname, "../seed-media");
const SEED_PREFIX = `${config.S3_PREFIX}seed/`;

export function isObjectKey(value: string) {
  return !value.startsWith("/") && !/^https?:\/\//i.test(value);
}

/* ---------- disk ---------- */

/** Where a key lives on disk; refuses anything that would climb out of the folder. */
export function diskPath(key: string) {
  const [root, rest] = key.startsWith(SEED_PREFIX) ? [SEED_ROOT, key.slice(SEED_PREFIX.length)] : [MEDIA_ROOT, key];
  const path = resolve(root, rest);
  if (!path.startsWith(root + "/")) throw new Error("bad media key");
  return path;
}

const sign = (data: string) => createHmac("sha256", config.JWT_SECRET).update(`upload:${data}`).digest("base64url");

/** A token naming one upload: key, type and exact size, valid for a while. */
export function uploadToken(key: string, contentType: string, size: number, expiresIn: number) {
  const data = Buffer.from(JSON.stringify({ k: key, t: contentType, s: size, e: Date.now() + expiresIn * 1000 })).toString("base64url");
  return `${data}.${sign(data)}`;
}

export function readUploadToken(token: string) {
  const [data, mac] = token.split(".");
  if (!data || !mac) return null;
  const expected = Buffer.from(sign(data));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const parsed = JSON.parse(Buffer.from(data, "base64url").toString()) as { k: string; t: string; s: number; e: number };
  if (parsed.e < Date.now()) return null;
  return { key: parsed.k, contentType: parsed.t, size: parsed.s };
}

/** Saves an uploaded body to disk, refusing anything bigger than agreed. */
export async function saveUpload(key: string, body: Readable, size: number) {
  const path = diskPath(key);
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.part`;
  let received = 0;
  body.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > size) body.destroy(new Error("too big"));
  });
  try {
    await pipeline(body, createWriteStream(temp));
    if (received !== size) throw new Error("size mismatch");
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/* ---------- s3 ---------- */

/** The bucket's client, whichever driver is on (the disk-to-bucket copy needs it before the switch). */
export function bucketClient() {
  if (!config.S3_BUCKET || !config.S3_ACCESS_KEY_ID || !config.S3_SECRET_ACCESS_KEY) return null;
  return new S3Client({
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

const s3 = disk ? null : bucketClient();
const bucket = config.S3_BUCKET;
const HOUR_MS = 60 * 60 * 1000;

function encode(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** A SigV4 presigned GET link, synchronous so lists can sign every picture. */
function presignGetUrl(key: string, signedAt: Date, expiresIn: number) {
  const host = `${bucket}.${new URL(config.S3_ENDPOINT!).host}`;
  const amzDate = signedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${config.S3_REGION}/s3/aws4_request`;
  const path = "/" + key.split("/").map(encode).join("/");
  const params: Record<string, string> = {
    "response-cache-control": "private, max-age=3600",
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${config.S3_ACCESS_KEY_ID}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expiresIn),
    "X-Amz-SignedHeaders": "host",
  };
  const query = Object.keys(params)
    .sort()
    .map((name) => `${encode(name)}=${encode(params[name]!)}`)
    .join("&");
  const canonical = ["GET", path, query, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signingKey = ["s3", "aws4_request"].reduce(
    (k, part) => hmac(k, part),
    hmac(hmac(`AWS4${config.S3_SECRET_ACCESS_KEY}`, day), config.S3_REGION),
  );
  return `https://${host}${path}?${query}&X-Amz-Signature=${createHmac("sha256", signingKey).update(toSign).digest("hex")}`;
}

/* ---------- either ---------- */

/** A link that shows a stored file. */
export function mediaUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!isObjectKey(value)) return value;
  if (disk) return `${config.PUBLIC_URL}/media/${value.split("/").map(encode).join("/")}`;
  return presignGetUrl(value, new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS), config.MEDIA_URL_TTL_HOURS * 3600);
}

/* ---------- private files (ID documents) ---------- */

/** Keys under here are never served at a public link: only through privateUrl, to admins. */
export const PRIVATE_PREFIX = `${config.S3_PREFIX}media/kyc/`;

const signPrivate = (data: string) => createHmac("sha256", config.JWT_SECRET).update(`private:${data}`).digest("base64url");

/** A short-lived link to a private file. */
export function privateUrl(key: string, expiresIn = 15 * 60): string {
  if (!disk) return presignGetUrl(key, new Date(), expiresIn);
  const data = Buffer.from(JSON.stringify({ k: key, e: Date.now() + expiresIn * 1000 })).toString("base64url");
  return `${config.PUBLIC_URL}/private/${data}.${signPrivate(data)}`;
}

/** The key a private link names, while it's valid. */
export function readPrivateToken(token: string): string | null {
  const [data, mac] = token.split(".");
  if (!data || !mac) return null;
  const expected = Buffer.from(signPrivate(data));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString()) as { k: string; e: number };
    if (parsed.e < Date.now() || !parsed.k.startsWith(PRIVATE_PREFIX)) return null;
    return parsed.k;
  } catch {
    return null;
  }
}

/** Where the app sends the file: a PUT link that accepts exactly this type and size. */
export function presignUpload(key: string, contentType: string, size: number, expiresIn: number) {
  if (disk) return Promise.resolve(`${config.PUBLIC_URL}/upload/${uploadToken(key, contentType, size, expiresIn)}`);
  return getSignedUrl(
    s3!,
    new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: size }),
    { expiresIn, signableHeaders: new Set(["content-type", "content-length"]) },
  );
}

/** The stored file's size, or null if nothing is there. */
export async function headObject(key: string) {
  if (disk) {
    try {
      const info = await stat(diskPath(key));
      return { size: info.size, contentType: "" };
    } catch {
      return null;
    }
  }
  try {
    const head = await s3!.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return { size: head.ContentLength ?? 0, contentType: head.ContentType ?? "" };
  } catch (err) {
    if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

export async function putObject(key: string, body: Uint8Array, contentType: string) {
  if (disk) {
    const path = diskPath(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    return;
  }
  await s3!.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
}

/** A stored file's bytes (or, for a full URL, what it serves). */
export async function getObject(value: string): Promise<Uint8Array> {
  if (!isObjectKey(value)) {
    const res = await fetch(value);
    if (!res.ok) throw new Error(`fetch ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  if (disk) return new Uint8Array(await readFile(diskPath(value)));
  const out = await s3!.send(new GetObjectCommand({ Bucket: bucket, Key: value }));
  return out.Body!.transformToByteArray();
}

export async function deleteObject(key: string) {
  if (disk) return void (await rm(diskPath(key), { force: true }));
  await s3!.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

/** Deletes every file whose key starts with this folder ("…/"), e.g. one person's uploads. */
export async function deleteFolder(prefix: string) {
  if (!prefix.endsWith("/")) throw new Error("folder prefixes end with /");
  if (disk) return void (await rm(diskPath(prefix.slice(0, -1)), { recursive: true, force: true }));
  let token: string | undefined;
  do {
    const page = await s3!.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
    if (keys.length) await s3!.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }));
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}
