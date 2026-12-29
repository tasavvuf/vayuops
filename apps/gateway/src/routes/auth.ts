import { Router } from "express";
import { z } from "zod";
import { authContext, authenticate } from "../auth/middleware.js";
import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { signAccessToken } from "../auth/tokens.js";
import type { GatewayConfig } from "../config.js";
import type { Db } from "../db.js";
import { HttpError } from "../errors.js";
import { findUserByEmail } from "../services/accounts.js";
import { validate, validated } from "../validation.js";

const loginSchema = z.strictObject({
  email: z.string().trim().max(320).pipe(z.email()),
  password: z.string().min(1).max(200),
});

type LoginBody = z.infer<typeof loginSchema>;

export function createAuthRouter(deps: { config: GatewayConfig; db: Db }): Router {
  const { config, db } = deps;
  const router = Router();
  // Compared against when an email is unknown so response timing does not
  // reveal which accounts exist.
  const dummyHash = hashPassword("vayuops-placeholder-login-secret", config.bcryptRounds);

  router.post("/login", validate({ body: loginSchema }), async (req, res) => {
    const body = validated<LoginBody>(req).body;
    const user = await findUserByEmail(db, body.email);
    if (!user) {
      await verifyPassword(body.password, await dummyHash);
      throw new HttpError(401, "invalid_credentials", "invalid email or password");
    }
    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) {
      throw new HttpError(401, "invalid_credentials", "invalid email or password");
    }
    const token = signAccessToken(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        workspace_id: user.workspace_id,
        workspace_slug: user.workspace_slug,
      },
      config.jwtSecret,
      config.jwtExpiresInSeconds,
    );
    res.json({
      token,
      token_type: "Bearer",
      expires_in: config.jwtExpiresInSeconds,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        workspace_id: user.workspace_id,
        workspace_slug: user.workspace_slug,
        workspace_name: user.workspace_name,
      },
    });
  });

  router.get("/me", authenticate(config, db), (req, res) => {
    const auth = authContext(req);
    res.json({
      user: {
        id: auth.userId,
        email: auth.email,
        name: auth.name,
        role: auth.role,
        workspace_id: auth.workspaceId,
        workspace_slug: auth.workspaceSlug,
        workspace_name: auth.workspaceName,
      },
    });
  });

  return router;
}
