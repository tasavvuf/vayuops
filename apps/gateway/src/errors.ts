import type { ErrorRequestHandler, RequestHandler } from "express";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly details?: unknown,
  ) {
    super(message ?? code);
    this.name = "HttpError";
  }
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "not_found" });
};

export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  // Postgres unique_violation or SQLite constraint failure.
  return code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT";
}

export function isForeignKeyViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "23503" || code === "SQLITE_CONSTRAINT_FOREIGNKEY";
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({
      error: err.code,
      ...(err.message && err.message !== err.code ? { detail: err.message } : {}),
      ...(err.details !== undefined ? { issues: err.details } : {}),
    });
    return;
  }
  const parseError = err as { type?: string; status?: number } | null;
  if (parseError && parseError.type === "entity.parse.failed") {
    res.status(400).json({ error: "invalid_json", detail: "request body is not valid JSON" });
    return;
  }
  if (parseError && parseError.status === 413) {
    res.status(413).json({ error: "payload_too_large" });
    return;
  }
  console.error("[gateway] unhandled error", err);
  res.status(500).json({ error: "internal_error" });
};
