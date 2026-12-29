import type { RequestHandler } from "express";
import type { GatewayConfig } from "../config.js";
import type { Db } from "../db.js";
import { HttpError } from "../errors.js";
import { findUserById } from "../services/accounts.js";
import type { ValidatedData } from "../validation.js";
import { roleAtLeast, type UserRole } from "./roles.js";
import { verifyAccessToken } from "./tokens.js";

export interface AuthContext {
  userId: string;
  email: string;
  name: string | null;
  role: UserRole;
  workspaceId: string;
  workspaceSlug: string;
  workspaceName: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      validated?: ValidatedData;
    }
  }
}

/**
 * Verify the bearer token, then reload the user from the database. The token
 * tells us who is calling; role and workspace always come from the current
 * row so a demotion or deleted account takes effect on the next request.
 */
export function authenticate(config: GatewayConfig, db: Db): RequestHandler {
  return (req, _res, next) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      next(new HttpError(401, "unauthorized", "missing bearer token"));
      return;
    }
    const token = header.slice("Bearer ".length).trim();
    if (!token) {
      next(new HttpError(401, "unauthorized", "missing bearer token"));
      return;
    }
    let claims;
    try {
      claims = verifyAccessToken(token, config.jwtSecret);
    } catch {
      next(new HttpError(401, "unauthorized", "invalid or expired token"));
      return;
    }
    void (async () => {
      try {
        const user = await findUserById(db, claims.sub);
        if (!user || user.workspace_id !== claims.workspace_id) {
          throw new HttpError(401, "unauthorized", "account no longer exists");
        }
        req.auth = {
          userId: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          workspaceId: user.workspace_id,
          workspaceSlug: user.workspace_slug,
          workspaceName: user.workspace_name,
        };
        next();
      } catch (error) {
        next(
          error instanceof HttpError
            ? error
            : new HttpError(401, "unauthorized", "could not verify account"),
        );
      }
    })();
  };
}

export function requireRole(minimum: UserRole): RequestHandler {
  return (req, _res, next) => {
    const auth = req.auth;
    if (!auth) {
      next(new HttpError(401, "unauthorized", "authentication required"));
      return;
    }
    if (!roleAtLeast(auth.role, minimum)) {
      next(new HttpError(403, "forbidden", `requires ${minimum} role`));
      return;
    }
    next();
  };
}

export function authContext(req: Express.Request): AuthContext {
  const auth = req.auth;
  if (!auth) {
    throw new HttpError(401, "unauthorized", "authentication required");
  }
  return auth;
}
