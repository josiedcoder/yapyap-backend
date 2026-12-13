import { pino } from "pino";
import { config } from "./config.js";

export const logger = pino({
  level: config.LOG_LEVEL,
  redact: ["req.headers.authorization", "req.headers.cookie"],
  ...(config.NODE_ENV === "development" && {
    // The message already says method, path, status and time.
    transport: {
      target: "pino-pretty",
      options: { ignore: "pid,hostname,req,res,responseTime" },
    },
  }),
});
