import jwt from "jsonwebtoken";
import { z } from "zod";
import { USER_ROLES, type UserRole } from "./roles.js";

export const TOKEN_ISSUER = "vayuops-gateway";

export interface TokenClaims {
  sub: string;
  email: string;
  role: UserRole;
  workspace_id: string;
  workspace_slug: string;
}

export interface VerifiedClaims extends TokenClaims {
  iat: number;
  exp: number;
}

const verifiedSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(3),
  role: z.enum(USER_ROLES as [UserRole, ...UserRole[]]),
  workspace_id: z.string().min(1),
  workspace_slug: z.string().min(1),
  iat: z.number(),
  exp: z.number(),
});

export function signAccessToken(
  claims: TokenClaims,
  secret: string,
  expiresInSeconds: number,
): string {
  return jwt.sign(claims, secret, {
    algorithm: "HS256",
    issuer: TOKEN_ISSUER,
    expiresIn: expiresInSeconds,
  });
}

export function verifyAccessToken(token: string, secret: string): VerifiedClaims {
  const decoded = jwt.verify(token, secret, {
    algorithms: ["HS256"],
    issuer: TOKEN_ISSUER,
  });
  if (typeof decoded === "string") {
    throw new Error("unexpected token payload");
  }
  const parsed = verifiedSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error("token is missing required claims");
  }
  return parsed.data;
}
