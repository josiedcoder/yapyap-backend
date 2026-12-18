import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { deleteFolder, headObject, presignUpload } from "../storage.js";
import { logger } from "../logger.js";
import { HttpError } from "./errors.js";

const MB = 1024 * 1024;
const IMAGE: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic" };
const VIDEO: Record<string, string> = { "video/mp4": "mp4", "video/quicktime": "mov" };
/** Voice notes: phones record AAC in an .m4a; browsers record WebM or Ogg. */
const AUDIO: Record<string, string> = { "audio/mp4": "m4a", "audio/m4a": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/webm": "webm", "audio/ogg": "ogg" };

export const UPLOAD_KINDS = {
  avatar: { types: IMAGE, max: 15 * MB },
  photo: { types: IMAGE, max: 15 * MB },
  /** A short video for the profile slideshow (the app keeps them to 15 seconds). */
  clip: { types: VIDEO, max: 40 * MB },
  story: { types: { ...IMAGE, ...VIDEO }, max: 120 * MB },
  event: { types: IMAGE, max: 15 * MB },
  house: { types: IMAGE, max: 15 * MB },
  chat: { types: IMAGE, max: 15 * MB },
  live: { types: IMAGE, max: 15 * MB },
  /** Voice notes in house chats (up to 5 minutes). */
  voice: { types: AUDIO, max: 12 * MB },
  /** Verification selfies: checked, then deleted. */
  verify: { types: { "image/jpeg": "jpg" }, max: 15 * MB },
  /** Asking for the blue tick: the face-steps video and the ID photo. Private, deleted once reviewed. */
  kyc: { types: { ...IMAGE, ...VIDEO }, max: 80 * MB },
} as const;
export type UploadKind = keyof typeof UPLOAD_KINDS;

/** A one-time link the app PUTs the file to, and the key to hand back afterwards. */
export async function startUpload(userId: string, kind: UploadKind, contentType: string, size: number) {
  const rule = UPLOAD_KINDS[kind];
  const ext = (rule.types as Record<string, string>)[contentType];
  if (!ext) throw new HttpError(400, "bad_type", "That kind of file can't be uploaded here");
  if (size <= 0 || size > rule.max) throw new HttpError(400, "too_big", `Files can be up to ${rule.max / MB} MB`);
  const key = `${config.S3_PREFIX}media/${kind}/${userId}/${randomUUID()}.${ext}`;
  const url = await presignUpload(key, contentType, size, 15 * 60);
  return { key, url, headers: { "content-type": contentType } };
}

/** Checks an upload key belongs to this person and the file arrived. Returns the key. */
export async function claimUpload(userId: string, key: string | null | undefined, kinds: UploadKind[]) {
  if (!key) return null;
  // Keys are made by startUpload: no ".." or other path tricks to point at someone else's file.
  const shape = /^[A-Za-z0-9/_.-]+$/.test(key) && !key.includes("..") && !key.includes("//");
  const ok = shape && kinds.some((kind) => key.startsWith(`${config.S3_PREFIX}media/${kind}/${userId}/`));
  if (!ok) throw new HttpError(400, "bad_upload", "That upload isn't yours");
  if (!(await headObject(key))) throw new HttpError(409, "upload_incomplete", "The file hasn't finished uploading");
  return key;
}

export const isVideoKey = (key: string) => /\.(mp4|mov)$/i.test(key);

/** Removes everything a person uploaded, of every kind. Used when they delete their account. */
export async function deleteUserMedia(userId: string) {
  const results = await Promise.allSettled(
    Object.keys(UPLOAD_KINDS).map((kind) => deleteFolder(`${config.S3_PREFIX}media/${kind}/${userId}/`)),
  );
  for (const r of results) if (r.status === "rejected") logger.error({ err: r.reason, userId }, "couldn't delete a deleted account's media");
}
