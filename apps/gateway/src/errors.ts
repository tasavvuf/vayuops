import type { ErrorRequestHandler, RequestHandler } from "express";
import { AiServiceError, AiServiceUnavailableError } from "./services/ai-client.js";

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

function codeForUpstreamStatus(status: number): string {
  switch (status) {
    case 400:
      return "bad_request";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 415:
      return "unsupported_media_type";
    case 422:
      return "validation_error";
    case 502:
      return "upstream_error";
    case 503:
      return "upstream_unavailable";
    default:
      return "ai_service_error";
  }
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
  if (err instanceof AiServiceUnavailableError) {
    res.status(503).json({ error: "ai_service_unavailable", detail: err.message });
    return;
  }
  if (err instanceof AiServiceError) {
    const upstream = err.status >= 400 && err.status <= 599 ? err.status : 502;
    res.status(upstream).json({
      error: codeForUpstreamStatus(upstream),
      detail: err.message,
      ...(upstream === 422 && err.body && typeof err.body === "object" && "detail" in err.body
        ? { issues: (err.body as { detail: unknown }).detail }
        : {}),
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
