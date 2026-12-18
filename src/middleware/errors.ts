import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { isConnectionError } from "../db/client.js";
import { HttpError } from "../lib/errors.js";

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({
    error: { code: "not_found", message: `No route for ${req.method} ${req.path}` },
  });
};

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof ZodError) {
    // Our own wording ("Nigerian account numbers have 10 digits") is shown as is; zod's defaults aren't.
    const ours = err.issues.find((issue) => !/^(Invalid|Required|Expected|String must|Number must|Array must|Too (small|big)|Unrecognized)/i.test(issue.message));
    res.status(400).json({
      error: {
        code: "invalid_request",
        message: ours?.message ?? "Some fields are missing or invalid",
        issues: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
    return;
  }

  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }

  // Errors from express.json(): bad JSON, body too large and the like.
  const { type, status } = err as { type?: unknown; status?: unknown };
  if (typeof type === "string" && typeof status === "number" && status < 500) {
    const code = type === "entity.parse.failed" ? "invalid_json" : type.replace(/\./g, "_");
    res.status(status).json({ error: { code, message: (err as Error).message } });
    return;
  }

  // A malformed id in the URL (Postgres "invalid input syntax", 22P02): nothing has that id.
  const pg = (err as { code?: string; cause?: { code?: string } }) ?? {};
  if (pg.code === "22P02" || pg.cause?.code === "22P02") {
    res.status(404).json({ error: { code: "not_found", message: "That doesn't exist" } });
    return;
  }

  // The database, Redis or another service couldn't be reached: a passing outage, not a
  // bug, so the client is told to try again.
  if (isConnectionError(err) || /Connection timeout|The client is closed|Socket closed unexpectedly/.test(String((err as Error)?.message))) {
    req.log.warn({ err }, "service unavailable");
    res.status(503).json({ error: { code: "unavailable", message: "YapLive can't connect right now. Try again in a moment." } });
    return;
  }

  req.log.error({ err }, "unhandled error");
  res.status(500).json({ error: { code: "internal", message: "Something went wrong" } });
};
