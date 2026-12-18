import { eq } from "drizzle-orm";
import type { Request, Response } from "express";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { gameMatches, users } from "../db/schema.js";

const NAMES = { ludo: "Ludo", whot: "Whot", basketball: "Basketball Shootout", bowling: "Bowling", golf: "Mini Golf", pool: "Pool", snakes: "Snakes & Ladders", chess: "Chess", checkers: "Checkers", penalty: "Penalty Shootout" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * GET /m/:id — the link people share to invite anyone to a match. Chat apps show its title as a
 * preview; on a phone with YapLive it opens the match, otherwise it points to the stores.
 */
export async function matchLinkPage(req: Request, res: Response) {
  const id = String(req.params.id ?? "");
  let title = "Play with me on YapLive";
  if (UUID.test(id)) {
    const [m] = await db
      .select({ game: gameMatches.game, host: users.name })
      .from(gameMatches)
      .innerJoin(users, eq(users.id, gameMatches.hostId))
      .where(eq(gameMatches.id, id));
    if (m) title = `${m.host} wants to play ${NAMES[m.game]} on YapLive`;
  }
  const app = `yaplive://match/${UUID.test(id) ? id : ""}`;
  const t = escape(title);
  res.set("Cache-Control", "no-store").type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title>
<meta property="og:title" content="${t}">
<meta property="og:description" content="Tap to join the game in YapLive.">
<meta http-equiv="refresh" content="0;url=${escape(app)}">
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0E0E11;color:#F4F4F1;font:16px system-ui,sans-serif;text-align:center}
main{padding:24px;max-width:360px}h1{font-size:22px;margin:0 0 8px}p{color:#A3A3AD;margin:0 0 24px}
a{display:block;margin:10px 0;padding:14px;border-radius:999px;text-decoration:none;font-weight:700}
.open{background:#FFD21F;color:#121212}.store{background:#1E1E23;color:#F4F4F1}</style></head>
<body><main><h1>${t}</h1><p>Open it in YapLive to take your seat.</p>
<a class="open" href="${escape(app)}">Open in YapLive</a>
<a class="store" href="${escape(config.IOS_STORE_URL)}">Get YapLive for iPhone</a>
<a class="store" href="${escape(config.ANDROID_STORE_URL)}">Get YapLive for Android</a>
</main></body></html>`);
}
