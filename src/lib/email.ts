import { config } from "../config.js";
import { logger } from "../logger.js";
import { HttpError } from "./errors.js";

// Emails go through Resend (RESEND_API_KEY). Without a key, development logs the email instead,
// and production says email isn't available.

export const emailOn = () => !!config.RESEND_API_KEY || config.NODE_ENV !== "production";

export async function sendEmail(msg: { to: string; subject: string; html: string; text: string }) {
  if (!config.RESEND_API_KEY) {
    if (config.NODE_ENV === "production") throw new HttpError(503, "email_off", "We can't send emails right now. Try again soon.");
    logger.info({ to: msg.to, subject: msg.subject, text: msg.text }, "email (not sent: no RESEND_API_KEY)");
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: config.EMAIL_FROM, to: [msg.to], subject: msg.subject, html: msg.html, text: msg.text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    logger.error({ status: res.status, body: (await res.text()).slice(0, 300) }, "email failed");
    throw new HttpError(502, "email_failed", "We couldn't send the email. Try again in a minute.");
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The password reset email: a six-digit code, big and easy to copy. */
export function resetEmail(name: string, code: string) {
  const first = escape(name.split(" ")[0] || "there");
  const text = `Hi ${name.split(" ")[0] || "there"},\n\nYour YapLive code to reset your password is ${code}.\nIt works for 15 minutes.\n\nIf you didn't ask for this, ignore this email: your password stays the same.\n\nYapLive`;
  const html = `<!doctype html><html><body style="margin:0;background:#0b0b0f;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#f5f5f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#16161d;border-radius:20px;padding:32px">
<tr><td style="font-size:22px;font-weight:800;letter-spacing:-0.3px"><span style="color:#ff3b4f">●</span> YapLive</td></tr>
<tr><td style="padding-top:20px;font-size:16px;line-height:24px">Hi ${first}, here's your code to reset your password:</td></tr>
<tr><td style="padding:24px 0"><div style="background:#ffd21f;color:#1a1400;border-radius:14px;text-align:center;font-size:36px;font-weight:800;letter-spacing:10px;padding:16px 0">${code}</div></td></tr>
<tr><td style="font-size:14px;line-height:21px;color:#a1a1aa">It works for 15 minutes. If you didn't ask for this, ignore this email: your password stays the same.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject: `${code} is your YapLive code`, html, text };
}
