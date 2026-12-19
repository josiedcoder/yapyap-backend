import type { Server as HttpServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Server, type Socket } from "socket.io";
import { db } from "../db/client.js";
import { houseMembers, houses, lives, users } from "../db/schema.js";
import { verifyAccessToken } from "../lib/tokens.js";
import { logger } from "../logger.js";
import { key, redis } from "../redis.js";
import { peopleByIds } from "../lib/views.js";
import { bumpTask } from "../lib/tasks.js";
import { publish, rooms, SOCKET_CHANNEL_KEY } from "./publish.js";

// Socket.IO, WebSocket transport only. Anyone may connect, so guests see live chat and
// gifts; a signed-in app passes its access token as auth.token and also joins its own
// room for messages, notifications and wallet changes.
//
// Sent by the app: live:join, live:leave, house:join, house:leave, typing { to }.
// Pushed to the app: live:message, live:entrance, live:gift, live:viewers, live:stage, live:ended,
// house:post, house:poll, message, conversation:read, typing, notification, wallet,
// stage:invited.

const HEARTBEAT_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Data = { userId?: string; lives: Set<string>; lastTyping: number };

function guarded<Args extends unknown[]>(name: string, handler: (...args: Args) => Promise<void>) {
  return (...args: Args) => {
    handler(...args).catch((err) => logger.error({ err, event: name }, "realtime handler failed"));
  };
}

export async function attachRealtime(httpServer: HttpServer) {
  const pub = redis.duplicate();
  const sub = redis.duplicate();
  pub.on("error", (err) => logger.error({ err }, "realtime redis error"));
  sub.on("error", (err) => logger.error({ err }, "realtime redis error"));
  await Promise.all([pub.connect(), sub.connect()]);

  const io = new Server<Record<string, never>, Record<string, never>, Record<string, never>, Data>(httpServer, {
    transports: ["websocket"],
    serveClient: false,
  });
  io.adapter(createAdapter(pub, sub, { key: SOCKET_CHANNEL_KEY }));

  io.use((socket, next) => {
    void (async () => {
      socket.data = { lives: new Set(), lastTyping: 0 };
      const token = socket.handshake.auth?.token;
      if (typeof token === "string" && token) {
        try {
          socket.data.userId = await verifyAccessToken(token);
        } catch {
          return next(new Error("unauthorized"));
        }
      }
      next();
    })();
  });

  /** Viewers are connections in the live's room, less the host's own. */
  async function countViewers(liveId: string) {
    const sockets = await io.in(rooms.live(liveId)).fetchSockets();
    const [live] = await db.select({ hostId: lives.hostId, demo: lives.demo, status: lives.status }).from(lives).where(eq(lives.id, liveId));
    if (!live || live.status !== "live") return;
    const real = sockets.filter((s) => s.data.userId !== live.hostId).length;
    // Who's watching (signed in), for the host's viewer list: latest arrivals first.
    const audience = [...new Set(sockets.map((s) => s.data.userId).filter((u): u is string => !!u && u !== live.hostId))].reverse();
    await redis.set(key("live-audience", liveId), JSON.stringify(audience.slice(0, 300)), { EX: 6 * 3600 });
    // Seeded lives keep their sample audience and add real viewers on top.
    if (live.demo) {
      const [row] = await db.select({ viewers: lives.viewers }).from(lives).where(eq(lives.id, liveId));
      publish(rooms.live(liveId), "live:viewers", { liveId, viewers: (row?.viewers ?? 0) + real });
      return;
    }
    await db
      .update(lives)
      .set({ viewers: real, peakViewers: sql`greatest(${lives.peakViewers}, ${real})` })
      .where(eq(lives.id, liveId));
    // Creator task: 20 real viewers at once.
    bumpTask([live.hostId], "viewers20", real, "max");
    publish(rooms.live(liveId), "live:viewers", { liveId, viewers: real });
  }

  /**
   * Says who came in, as Bigo does: a line in the chat for everyone (the app plays a soft
   * sound for the host and the people on stage), and a gold entrance for Premium members.
   * Once per person per live every 10 minutes; in a busy live, plain arrivals are capped at
   * 40 a minute so the chat stays readable.
   */
  async function announceEntrance(liveId: string, userId: string) {
    const [live] = await db.select({ hostId: lives.hostId, status: lives.status }).from(lives).where(eq(lives.id, liveId));
    if (!live || live.status !== "live" || live.hostId === userId) return;
    const first = await redis.set(key("entrance", liveId, userId), "1", { NX: true, EX: 600 });
    if (!first) return;
    const user = (await peopleByIds([userId])).get(userId);
    if (!user) return;
    if (!user.premium) {
      const minute = key("entrance-rate", liveId, String(Math.floor(Date.now() / 60_000)));
      const n = await redis.incr(minute);
      if (n === 1) await redis.expire(minute, 90);
      if (n > 40) return;
    }
    publish(rooms.live(liveId), "live:entrance", { liveId, user });
  }

  function onConnection(socket: Socket<Record<string, never>, Record<string, never>, Record<string, never>, Data>) {
    const { userId } = socket.data;
    if (userId) void socket.join(rooms.user(userId));

    socket.on(
      "live:join",
      guarded("live:join", async (liveId: unknown) => {
        if (typeof liveId !== "string" || !UUID.test(liveId) || socket.data.lives.has(liveId)) return;
        socket.data.lives.add(liveId);
        await socket.join(rooms.live(liveId));
        await countViewers(liveId);
        if (userId) await announceEntrance(liveId, userId);
      }),
    );
    socket.on(
      "live:leave",
      guarded("live:leave", async (liveId: unknown) => {
        if (typeof liveId !== "string" || !socket.data.lives.delete(liveId)) return;
        await socket.leave(rooms.live(liveId));
        await countViewers(liveId);
      }),
    );
    socket.on(
      "house:join",
      guarded("house:join", async (houseId: unknown) => {
        if (typeof houseId !== "string" || !UUID.test(houseId)) return;
        // Same rule as reading the posts: free houses are open, the rest only to members and the host.
        const [house] = await db.select({ access: houses.access, hostId: houses.hostId }).from(houses).where(eq(houses.id, houseId));
        if (!house) return;
        if (house.access !== "free" && house.hostId !== userId) {
          if (!userId) return;
          const [m] = await db
            .select({ status: houseMembers.status })
            .from(houseMembers)
            .where(and(eq(houseMembers.houseId, houseId), eq(houseMembers.userId, userId)));
          if (m?.status !== "member") return;
        }
        await socket.join(rooms.house(houseId));
      }),
    );
    socket.on(
      "house:leave",
      guarded("house:leave", async (houseId: unknown) => {
        if (typeof houseId === "string") await socket.leave(rooms.house(houseId));
      }),
    );
    socket.on(
      "typing",
      guarded("typing", async (payload: unknown) => {
        const now = Date.now();
        if (!userId || now - socket.data.lastTyping < 1000) return;
        socket.data.lastTyping = now;
        const to = (payload as { to?: unknown; conversationId?: unknown } | null)?.to;
        const conversationId = (payload as { conversationId?: unknown } | null)?.conversationId;
        if (typeof to !== "string" || !UUID.test(to)) return;
        publish(rooms.user(to), "typing", { from: userId, conversationId });
      }),
    );
    socket.on(
      "disconnect",
      guarded("disconnect", async () => {
        await Promise.all([...socket.data.lives].map((liveId) => countViewers(liveId)));
      }),
    );
  }
  io.on("connection", onConnection);

  // Keeps signed-in people marked online, and counts the time they spend watching lives.
  const heartbeat = setInterval(
    guarded("heartbeat", async () => {
      const sockets = [...io.of("/").sockets.values()];
      const ids = [...new Set(sockets.map((s) => s.data.userId).filter((id): id is string => !!id))];
      if (ids.length) {
        await db.update(users).set({ onlineUntil: sql`now() + interval '2 minutes'` }).where(inArray(users.id, ids));
      }
      const watching = [...new Set(sockets.filter((s) => s.data.userId && s.data.lives.size).map((s) => s.data.userId!))];
      if (watching.length) {
        // Not hosts in their own live: that's the creator task.
        const hosting = await db
          .select({ id: lives.hostId })
          .from(lives)
          .where(and(eq(lives.status, "live"), inArray(lives.hostId, watching)));
        const hosts = new Set(hosting.map((h) => h.id));
        bumpTask(
          watching.filter((id) => !hosts.has(id)),
          "watch",
          HEARTBEAT_MS / 1000,
        );
      }
    }),
    HEARTBEAT_MS,
  );
  heartbeat.unref();

  return {
    io,
    async close() {
      clearInterval(heartbeat);
      await io.close();
      await Promise.allSettled([pub.close(), sub.close()]);
    },
  };
}
