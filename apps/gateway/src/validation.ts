import type { Request, RequestHandler } from "express";
import type { ZodType } from "zod";
import { HttpError } from "./errors.js";

export interface ValidatedData {
  body?: unknown;
  query?: unknown;
  params?: unknown;
}

export interface RequestSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

export function validate(schemas: RequestSchemas): RequestHandler {
  return (req, _res, next) => {
    const data: ValidatedData = {};
    for (const key of ["params", "query", "body"] as const) {
      const schema = schemas[key];
      if (!schema) continue;
      const raw = key === "body" ? (req.body ?? {}) : req[key];
      const result = schema.safeParse(raw);
      if (!result.success) {
        next(
          new HttpError(
            400,
            "validation_error",
            `invalid ${key}`,
            result.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          ),
        );
        return;
      }
      data[key] = result.data;
    }
    req.validated = data;
    next();
  };
}

export function validated<B = undefined, Q = undefined, P = undefined>(
  req: Request,
): { body: B; query: Q; params: P } {
  const data = req.validated ?? {};
  return {
    body: data.body as B,
    query: data.query as Q,
    params: data.params as P,
  };
}
