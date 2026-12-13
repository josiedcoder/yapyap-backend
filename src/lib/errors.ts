/** An error whose status, code and message are safe to send to the client. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function notFound(what: string) {
  return new HttpError(404, "not_found", `${what} not found`);
}

/**
 * The Postgres error code (for example 23505, unique violation) behind an error.
 * Drizzle wraps driver errors, so this walks the cause chain.
 */
export function pgErrorCode(err: unknown): { code: string; constraint?: string } | undefined {
  for (let current = err, depth = 0; current && depth < 5; depth++) {
    if (typeof current !== "object") return undefined;
    const { code, constraint, cause } = current as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, constraint: typeof constraint === "string" ? constraint : undefined };
    }
    current = cause;
  }
  return undefined;
}
