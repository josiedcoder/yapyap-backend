import { createPrivateKey, sign } from "node:crypto";
import http2 from "node:http2";
import { eq, inArray } from "drizzle-orm";
import { cert, initializeApp, type App } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { pushTokens, users } from "../db/schema.js";
import { logger } from "../logger.js";
import { mediaUrl } from "../storage.js";

// Phone notifications, delivered the way Spotip does it: iPhones straight through Apple
// (APNs, signed with the team's .p8 push key), Android through Firebase Cloud Messaging.
// The app registers the phone's own token (expo-notifications getDevicePushTokenAsync).

/** What a person can switch off in Settings → Notifications. Matches the app's list. */
export const PUSH_CATEGORIES = ["lives", "messages", "gifts", "follows", "events", "houses", "highlights"] as const;
export type PushCategory = (typeof PUSH_CATEGORIES)[number];

/** Android notification channels the app creates; each category lands in one. */
const CHANNEL: Record<PushCategory, string> = {
  lives: "lives",
  messages: "messages",
  gifts: "gifts",
  follows: "activity",
  events: "activity",
  houses: "activity",
  highlights: "activity",
};

export type PushMessage = {
  title: string;
  body: string;
  category: PushCategory;
  /** Where tapping goes, as the bell uses it: { live } | { user } | { chat } | { event } | { house }. */
  target?: Record<string, string> | null;
  /** Who it's about: their profile photo goes on the notification. */
  from?: string | null;
  /** A big picture (a live's or event's cover). Must be a public https link. */
  image?: string | null;
  /** Notifications with the same group replace each other on Android and stack together on iPhone (one chat). */
  group?: string;
};

// ---------- APNs ----------

const apnsKey = (() => {
  const raw = config.APNS_AUTH_KEY.trim();
  if (!raw || !config.APNS_KEY_ID) return null;
  try {
    const pem = raw.includes("BEGIN PRIVATE KEY") ? raw.replace(/\\n/g, "\n") : Buffer.from(raw, "base64").toString("utf8");
    return createPrivateKey(pem);
  } catch (err) {
    logger.error({ err }, "APNS_AUTH_KEY isn't a valid .p8 key");
    return null;
  }
})();

let providerToken: { jwt: string; at: number } | null = null;

/** Apple's provider token: reused for 40 minutes (Apple rejects ones older than an hour). */
function apnsJwt() {
  if (providerToken && Date.now() - providerToken.at < 40 * 60_000) return providerToken.jwt;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${b64({ alg: "ES256", kid: config.APNS_KEY_ID })}.${b64({ iss: config.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) })}`;
  const jwt = `${data}.${sign("sha256", Buffer.from(data), { key: apnsKey!, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  providerToken = { jwt, at: Date.now() };
  return jwt;
}

const sessions = new Map<string, http2.ClientHttp2Session>();
function apnsSession(sandbox: boolean) {
  const host = sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
  let session = sessions.get(host);
  if (!session || session.closed || session.destroyed) {
    session = http2.connect(host);
    session.on("error", (err) => logger.warn({ err }, "APNs connection error"));
    session.on("close", () => sessions.delete(host));
    session.unref();
    sessions.set(host, session);
  }
  return session;
}

function apnsSend(token: string, sandbox: boolean, payload: string, collapse?: string, topic = config.APNS_TOPICS[0]!) {
  return new Promise<{ status: number; reason?: string }>((resolve) => {
    const req = apnsSession(sandbox).request({
      ":method": "POST",
      ":path": `/3/device/${token}`,
      authorization: `bearer ${apnsJwt()}`,
      "apns-topic": topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      ...(collapse && { "apns-collapse-id": collapse.slice(0, 64) }),
    });
    let status = 0;
    let body = "";
    req.setTimeout(10_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
    req.on("response", (headers) => (status = Number(headers[":status"])));
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve({ status, reason: body ? (JSON.parse(body) as { reason?: string }).reason : undefined }));
    req.on("error", (err) => resolve({ status: 0, reason: err.message }));
    req.end(payload);
  });
}

// ---------- FCM ----------

let firebase: App | null | undefined;
function firebaseApp() {
  if (firebase !== undefined) return firebase;
  const raw = config.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
  firebase = null;
  if (raw) {
    try {
      const json = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
      firebase = initializeApp({ credential: cert(json) }, "yapyap-push");
    } catch (err) {
      logger.error({ err }, "FIREBASE_SERVICE_ACCOUNT_JSON isn't a valid service account");
    }
  }
  return firebase;
}

export function pushConfigured() {
  return { ios: !!apnsKey, android: !!firebaseApp() };
}

// ---------- Sending ----------

/** Phones fetch pictures themselves, so only public https links are any use. */
const publicLink = (url: string | null | undefined) => (url?.startsWith("https://") ? url : undefined);

async function photoOf(userId: string | null | undefined) {
  if (!userId) return undefined;
  const [row] = await db.select({ avatar: users.avatar, photo: users.photo }).from(users).where(eq(users.id, userId));
  return publicLink(mediaUrl(row?.avatar ?? row?.photo));
}

/** Sends one notification to every phone of these people, minus those who muted its category. Never throws. */
export async function sendPush(userIds: string[], message: PushMessage) {
  try {
    const ids = [...new Set(userIds)];
    if (!ids.length) return;
    const muted = await db.select({ id: users.id, pushMuted: users.pushMuted }).from(users).where(inArray(users.id, ids));
    const wanted = muted.filter((u) => !u.pushMuted.includes(message.category)).map((u) => u.id);
    if (!wanted.length) return;
    const phones = await db.select().from(pushTokens).where(inArray(pushTokens.userId, wanted));
    if (!phones.length) return;

    const data: Record<string, string> = {
      category: message.category,
      ...(message.target && { to: JSON.stringify(message.target) }),
    };
    const dead: string[] = [];
    const avatar = await photoOf(message.from);
    const image = publicLink(message.image);

    const iphones = apnsKey ? phones.filter((p) => p.platform === "ios") : [];
    if (iphones.length) {
      const payload = JSON.stringify({
        aps: {
          alert: { title: message.title, body: message.body },
          sound: "default",
          ...(message.group && { "thread-id": message.group }),
          // Wakes the app's notification service (mobile/targets/notification-service), which adds the pictures.
          ...((avatar || image) && { "mutable-content": 1 }),
        },
        ...(avatar && { avatar, from: message.from }),
        ...(image && { image }),
        // expo-notifications on iOS reads the notification's data from "body" (Spotip's note).
        body: data,
        ...data,
      });
      await Promise.all(
        iphones.map(async (p) => {
          let r = await apnsSend(p.token, p.sandbox, payload, message.group);
          // A token from the other environment (a debug build, say): try there once, and remember it.
          if (r.reason === "BadDeviceToken") {
            const other = await apnsSend(p.token, !p.sandbox, payload, message.group);
            if (other.status === 200) {
              await db.update(pushTokens).set({ sandbox: !p.sandbox }).where(eq(pushTokens.token, p.token));
              return;
            }
            r = other;
          }
          // A phone with an older build of the app, under its old app id.
          for (const topic of config.APNS_TOPICS.slice(1)) {
            if (r.reason !== "DeviceTokenNotForTopic") break;
            r = await apnsSend(p.token, p.sandbox, payload, message.group, topic);
          }
          if (r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "DeviceTokenNotForTopic") dead.push(p.token);
          else if (r.status !== 200) logger.warn({ status: r.status, reason: r.reason }, "APNs push failed");
        }),
      );
    }

    const app = firebaseApp();
    const androids = app ? phones.filter((p) => p.platform === "android") : [];
    if (androids.length && app) {
      // Android has room for one picture: the cover if there is one, otherwise the person.
      const picture = image ?? avatar;
      const result = await getMessaging(app).sendEachForMulticast({
        tokens: androids.map((p) => p.token),
        notification: { title: message.title, body: message.body, ...(picture && { imageUrl: picture }) },
        data,
        android: {
          priority: "high",
          notification: {
            channelId: CHANNEL[message.category],
            color: "#FFD21F",
            icon: "notification_icon",
            sound: "default",
            ...(message.group && { tag: message.group }),
            ...(picture && { imageUrl: picture }),
          },
        },
      });
      result.responses.forEach((r, i) => {
        const code = r.error?.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") dead.push(androids[i]!.token);
        else if (r.error) logger.warn({ code, message: r.error.message }, "FCM push failed");
      });
    }

    if (dead.length) await db.delete(pushTokens).where(inArray(pushTokens.token, dead));
  } catch (err) {
    logger.warn({ err }, "couldn't send a push");
  }
}
