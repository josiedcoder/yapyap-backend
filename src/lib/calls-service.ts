import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { HttpError } from "./errors.js";

// The calls service (../livekit) runs the media side: rooms on a LiveKit server and join
// tokens for them. The app keeps everything else (who is live, the stage, chat) and
// signals it over its own WebSocket.

const auth = `Basic ${Buffer.from(`${config.CALLS_APP_KEY}:${config.CALLS_APP_SECRET}`).toString("base64")}`;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.CALLS_URL}/v1${path}`, {
      method,
      headers: { authorization: auth, ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HttpError(503, "calls_unavailable", "Calling isn't available right now");
  }
  if (!res.ok) {
    const error = await res.text().catch(() => "");
    throw new HttpError(
      res.status === 404 ? 404 : 503,
      "calls_unavailable",
      `Calling isn't available right now${error ? ` (${res.status})` : ""}`,
    );
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

type RoomOptions = {
  metadata: string;
  /** 0 for no limit. */
  maxParticipants: number;
  emptyTimeoutSeconds: number;
  /** "publishers": only people who broadcast are reported, not every viewer. */
  participantEvents?: "all" | "publishers";
};

type TokenOptions = {
  canPublish?: boolean;
  canPublishData?: boolean;
  hidden?: boolean;
  /** What the others in the room learn about this person, as JSON. */
  metadata?: string;
  /** How long the token can be used to join. Four hours unless given. */
  ttlSeconds?: number;
};

export const callsService = {
  /** Opens a media room; it closes itself if nobody joins in time. */
  openRoom: (name: string, options: RoomOptions) => request("POST", "/rooms", { name, ...options }),

  /** A join token for one person. The browser connects to `url` with it. */
  joinToken: (room: string, identity: string, name: string, options: TokenOptions = {}) =>
    request<{ token: string; url: string; expiresAt: string }>("POST", `/rooms/${room}/tokens`, {
      identity,
      name,
      ttlSeconds: 4 * 60 * 60,
      ...options,
    }),

  /** Who is in the room right now, by identity. */
  participants: async (room: string) => {
    const info = await request<{ participants: { identity: string }[] }>("GET", `/rooms/${room}`);
    return info.participants.map((participant) => participant.identity);
  },

  /** The room: who is in it right now, and when it closed (for good), if it has. */
  room: (room: string) =>
    request<{ participants: { identity: string; name: string }[]; endedAt?: string | null }>("GET", `/rooms/${room}`),

  /** Replaces the room's metadata; everyone in it hears of the change at once. */
  updateRoom: (room: string, metadata: string) => request("PATCH", `/rooms/${room}`, { metadata }),

  /** Disconnects one person from the room. Someone already gone is fine. */
  removeParticipant: async (room: string, identity: string) => {
    try {
      await request("DELETE", `/rooms/${room}/participants/${encodeURIComponent(identity)}`);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  },

  /** Closes the room, which disconnects whoever is still in it. */
  closeRoom: async (room: string) => {
    try {
      await request("DELETE", `/rooms/${room}`);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  },
};

/**
 * Checks a webhook's "calls-signature: t=…,v1=…" header: an HMAC of `${t}.${body}` with
 * the webhook secret, sent within the last five minutes.
 */
export function verifyCallsWebhook(header: string | undefined, body: string) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((part) => part.split("=") as [string, string]));
  const sentAt = Number(parts.t);
  if (!parts.v1 || !Number.isFinite(sentAt) || Math.abs(Date.now() / 1000 - sentAt) > 300) return false;
  const expected = createHmac("sha256", config.CALLS_WEBHOOK_SECRET).update(`${parts.t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
