import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import { authenticate, requireRole } from "../src/auth/middleware.js";
import { hashPassword } from "../src/auth/passwords.js";
import { signAccessToken } from "../src/auth/tokens.js";
import { errorHandler, notFoundHandler } from "../src/errors.js";
import {
  createUser,
  ensureWorkspace,
  updateUser,
  type PublicUser,
} from "../src/services/accounts.js";
import { testEnv } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

async function setup(): Promise<{
  gateway: Gateway;
  workspaceId: string;
  admin: PublicUser;
  operator: PublicUser;
  viewer: PublicUser;
  password: string;
}> {
  const gateway = await createGateway(testEnv({ BCRYPT_ROUNDS: "4" }));
  cleanup.push(gateway.close);
  const workspace = await ensureWorkspace(gateway.db, {
    slug: "default",
    name: "VayuOps Demo",
  });
  const password = "correct-horse-battery-staple";
  const hash = await hashPassword(password, 4);
  const admin = await createUser(gateway.db, {
    workspaceId: workspace.id,
    email: "Admin@Example.com",
    name: "Ops Admin",
    passwordHash: hash,
    role: "admin",
  });
  const operator = await createUser(gateway.db, {
    workspaceId: workspace.id,
    email: "operator@example.com",
    name: "Ops Operator",
    passwordHash: hash,
    role: "operator",
  });
  const viewer = await createUser(gateway.db, {
    workspaceId: workspace.id,
    email: "viewer@example.com",
    name: null,
    passwordHash: hash,
    role: "viewer",
  });
  return { gateway, workspaceId: workspace.id, admin, operator, viewer, password };
}

async function login(
  gateway: Gateway,
  email: string,
  password: string,
): Promise<{ token: string; body: Record<string, any> }> {
  const res = await request(gateway.app).post("/api/auth/login").send({ email, password });
  expect(res.status).toBe(200);
  return { token: res.body.token, body: res.body };
}

describe("auth routes", () => {
  it("logs in with email and password and returns the current user", async () => {
    const { gateway, password, operator, workspaceId } = await setup();

    const res = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "operator@example.com", password });
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe("Bearer");
    expect(res.body.expires_in).toBe(43_200);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user).toEqual({
      id: operator.id,
      email: "operator@example.com",
      name: "Ops Operator",
      role: "operator",
      workspace_id: workspaceId,
      workspace_slug: "default",
      workspace_name: "VayuOps Demo",
    });
    expect(JSON.stringify(res.body)).not.toContain("password_hash");

    const me = await request(gateway.app)
      .get("/api/auth/me")
      .set("authorization", `Bearer ${res.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body).toEqual({
      user: {
        id: operator.id,
        email: "operator@example.com",
        name: "Ops Operator",
        role: "operator",
        workspace_id: workspaceId,
        workspace_slug: "default",
        workspace_name: "VayuOps Demo",
      },
    });
  });

  it("accepts mixed-case email on login but never leaks whether an account exists", async () => {
    const { gateway, password } = await setup();
    const ok = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "  ADMIN@example.com ", password });
    expect(ok.status).toBe(200);
    expect(ok.body.user.email).toBe("Admin@Example.com");

    const wrongPassword = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "admin@example.com", password: "wrong-password" });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body).toEqual({
      error: "invalid_credentials",
      detail: "invalid email or password",
    });

    const unknownEmail = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "nobody@example.com", password });
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body).toEqual(wrongPassword.body);
  });

  it("validates the login body with field-level issues", async () => {
    const { gateway } = await setup();
    const res = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "not-an-email", password: "", extra: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    const paths = res.body.issues.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(["email", "password"]));
  });

  it("rejects missing, malformed, tampered, and expired tokens", async () => {
    const { gateway, password, viewer } = await setup();
    const { token } = await login(gateway, "viewer@example.com", password);

    expect((await request(gateway.app).get("/api/auth/me")).status).toBe(401);
    expect(
      (
        await request(gateway.app)
          .get("/api/auth/me")
          .set("authorization", "Bearer not-a-jwt")
      ).status,
    ).toBe(401);
    expect(
      (
        await request(gateway.app)
          .get("/api/auth/me")
          .set("authorization", `Bearer ${token.slice(0, -3)}abc`)
      ).status,
    ).toBe(401);

    const expired = signAccessToken(
      {
        sub: viewer.id,
        email: viewer.email,
        role: "viewer",
        workspace_id: viewer.workspace_id,
        workspace_slug: "default",
      },
      gateway.config.jwtSecret,
      -10,
    );
    const expiredRes = await request(gateway.app)
      .get("/api/auth/me")
      .set("authorization", `Bearer ${expired}`);
    expect(expiredRes.status).toBe(401);

    const wrongKey = signAccessToken(
      {
        sub: viewer.id,
        email: viewer.email,
        role: "viewer",
        workspace_id: viewer.workspace_id,
        workspace_slug: "default",
      },
      "some-other-secret-0123456789abcdef",
      600,
    );
    expect(
      (
        await request(gateway.app)
          .get("/api/auth/me")
          .set("authorization", `Bearer ${wrongKey}`)
      ).status,
    ).toBe(401);

    const wrongIssuer = (await import("jsonwebtoken")).default.sign(
      {
        sub: viewer.id,
        email: viewer.email,
        role: "viewer",
        workspace_id: viewer.workspace_id,
        workspace_slug: "default",
      },
      gateway.config.jwtSecret,
      { algorithm: "HS256", issuer: "someone-else", expiresIn: 600 },
    );
    expect(
      (
        await request(gateway.app)
          .get("/api/auth/me")
          .set("authorization", `Bearer ${wrongIssuer}`)
      ).status,
    ).toBe(401);
  });

  it("uses the current database role and rejects deleted accounts", async () => {
    const { gateway, password, viewer } = await setup();
    const { token } = await login(gateway, "viewer@example.com", password);

    // Promote the viewer directly in the database; the existing token picks it up.
    await updateUser(gateway.db, viewer.workspace_id, viewer.id, { role: "admin" });
    const promoted = await request(gateway.app)
      .get("/api/auth/me")
      .set("authorization", `Bearer ${token}`);
    expect(promoted.status).toBe(200);
    expect(promoted.body.user.role).toBe("admin");

    await gateway.db.run("DELETE FROM users WHERE id = ?", [viewer.id]);
    const deleted = await request(gateway.app)
      .get("/api/auth/me")
      .set("authorization", `Bearer ${token}`);
    expect(deleted.status).toBe(401);
  });
});

describe("RBAC middleware", () => {
  async function probeApp() {
    const { gateway, password, viewer, operator, admin } = await setup();
    const app = express();
    app.use(express.json());
    app.use("/secure", authenticate(gateway.config, gateway.db));
    app.get("/secure/viewer", requireRole("viewer"), (_req, res) => {
      res.json({ ok: "viewer" });
    });
    app.post("/secure/operator", requireRole("operator"), (_req, res) => {
      res.json({ ok: "operator" });
    });
    app.post("/secure/admin", requireRole("admin"), (_req, res) => {
      res.json({ ok: "admin" });
    });
    app.use(notFoundHandler);
    app.use(errorHandler);

    const tokens: Record<string, string> = {};
    for (const [role, user] of Object.entries({ viewer, operator, admin })) {
      tokens[role] = (await login(gateway, user.email, password)).token;
    }
    return { app, tokens };
  }

  it("enforces the viewer < operator < admin hierarchy", async () => {
    const { app, tokens } = await probeApp();

    expect(
      (await request(app).get("/secure/viewer").set("authorization", `Bearer ${tokens.viewer}`))
        .status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post("/secure/operator")
          .set("authorization", `Bearer ${tokens.viewer}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post("/secure/admin")
          .set("authorization", `Bearer ${tokens.operator}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post("/secure/operator")
          .set("authorization", `Bearer ${tokens.operator}`)
      ).status,
    ).toBe(200);
    expect(
      (await request(app).post("/secure/admin").set("authorization", `Bearer ${tokens.admin}`))
        .status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post("/secure/operator")
          .set("authorization", `Bearer ${tokens.admin}`)
      ).status,
    ).toBe(200);

    const forbidden = await request(app)
      .post("/secure/admin")
      .set("authorization", `Bearer ${tokens.operator}`);
    expect(forbidden.body).toEqual({ error: "forbidden", detail: "requires admin role" });

    const anonymous = await request(app).get("/secure/viewer");
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error).toBe("unauthorized");
  });
});
