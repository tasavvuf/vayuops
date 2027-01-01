import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import { insertFeedback } from "../src/services/feedback.js";
import { bearer, seedTenant, testEnv, type TestTenant } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

async function setup(): Promise<{ gateway: Gateway; tenant: TestTenant }> {
  const gateway = await createGateway(testEnv({ BCRYPT_ROUNDS: "4" }));
  cleanup.push(gateway.close);
  const tenant = await seedTenant(gateway);
  return { gateway, tenant };
}

const STRONG_PASSWORD = "new-user-password-2026";

describe("admin workspace settings", () => {
  it("reads and updates workspace budgets for admins only", async () => {
    const { gateway, tenant } = await setup();

    const read = await request(gateway.app)
      .get("/api/admin/workspace")
      .set(bearer(tenant.admin.token));
    expect(read.status).toBe(200);
    expect(read.body.workspace).toMatchObject({
      id: tenant.workspace.id,
      slug: "default",
      name: "VayuOps Demo",
      monthly_token_budget: 2_000_000,
      daily_token_budget: 200_000,
    });

    const patch = await request(gateway.app)
      .patch("/api/admin/workspace")
      .set(bearer(tenant.admin.token))
      .send({ name: "Mundra Dispatch", daily_token_budget: 150_000, monthly_token_budget: 900_000 });
    expect(patch.status).toBe(200);
    expect(patch.body.workspace).toMatchObject({
      name: "Mundra Dispatch",
      daily_token_budget: 150_000,
      monthly_token_budget: 900_000,
    });

    const operator = await request(gateway.app)
      .patch("/api/admin/workspace")
      .set(bearer(tenant.operator.token))
      .send({ daily_token_budget: 1 });
    expect(operator.status).toBe(403);
    expect(operator.body).toEqual({ error: "forbidden", detail: "requires admin role" });

    const viewerRead = await request(gateway.app)
      .get("/api/admin/workspace")
      .set(bearer(tenant.viewer.token));
    expect(viewerRead.status).toBe(403);

    const empty = await request(gateway.app)
      .patch("/api/admin/workspace")
      .set(bearer(tenant.admin.token))
      .send({});
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe("validation_error");

    const negative = await request(gateway.app)
      .patch("/api/admin/workspace")
      .set(bearer(tenant.admin.token))
      .send({ daily_token_budget: -5 });
    expect(negative.status).toBe(400);

    const unknown = await request(gateway.app)
      .patch("/api/admin/workspace")
      .set(bearer(tenant.admin.token))
      .send({ plan: "enterprise" });
    expect(unknown.status).toBe(400);

    // Changes persist and are visible to the next request.
    const after = await request(gateway.app)
      .get("/api/admin/workspace")
      .set(bearer(tenant.admin.token));
    expect(after.body.workspace.daily_token_budget).toBe(150_000);
  });
});

describe("admin user management", () => {
  it("creates a user who can log in and enforces role changes immediately", async () => {
    const { gateway, tenant } = await setup();
    const admin = bearer(tenant.admin.token);

    const created = await request(gateway.app)
      .post("/api/admin/users")
      .set(admin)
      .send({
        email: "  Duty.Manager@Default.Test ",
        name: "Duty Manager",
        role: "viewer",
        password: STRONG_PASSWORD,
      });
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({
      email: "Duty.Manager@Default.Test",
      name: "Duty Manager",
      role: "viewer",
      workspace_id: tenant.workspace.id,
    });
    expect(created.body.user.password_hash).toBeUndefined();
    const userId = created.body.user.id as string;

    // Login is case-insensitive and returns the new account.
    const login = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "duty.manager@default.test", password: STRONG_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.user).toMatchObject({ id: userId, role: "viewer" });
    const token = login.body.token as string;

    // Viewers cannot start triage runs; the promotion applies on the next call.
    const before = await request(gateway.app)
      .post("/api/runs")
      .set(bearer(token))
      .send({ site_id: "mundra" });
    expect(before.status).toBe(403);

    const promote = await request(gateway.app)
      .patch(`/api/admin/users/${userId}`)
      .set(admin)
      .send({ role: "operator", name: "Senior Duty Manager" });
    expect(promote.status).toBe(200);
    expect(promote.body.user).toMatchObject({ role: "operator", name: "Senior Duty Manager" });

    // The token issued before promotion now resolves to the operator role:
    // the request passes the role gate and fails later at the unavailable AI service.
    const afterPromotion = await request(gateway.app)
      .post("/api/runs")
      .set(bearer(token))
      .send({ site_id: "mundra" });
    expect(afterPromotion.status).toBe(503);

    // Password reset invalidates the old password and accepts the new one.
    const reset = await request(gateway.app)
      .patch(`/api/admin/users/${userId}`)
      .set(admin)
      .send({ password: "rotated-password-2026" });
    expect(reset.status).toBe(200);
    const oldPassword = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "duty.manager@default.test", password: STRONG_PASSWORD });
    expect(oldPassword.status).toBe(401);
    const newPassword = await request(gateway.app)
      .post("/api/auth/login")
      .send({ email: "duty.manager@default.test", password: "rotated-password-2026" });
    expect(newPassword.status).toBe(200);

    // Duplicate emails (case-insensitive) are rejected.
    const duplicate = await request(gateway.app)
      .post("/api/admin/users")
      .set(admin)
      .send({ email: "DUTY.MANAGER@default.test", role: "viewer", password: STRONG_PASSWORD });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe("email_taken");

    const list = await request(gateway.app).get("/api/admin/users").set(admin);
    expect(list.status).toBe(200);
    expect(list.body.users.map((u: { email: string }) => u.email)).toContain(
      "Duty.Manager@Default.Test",
    );
    expect(list.body.users.every((u: Record<string, unknown>) => !("password_hash" in u))).toBe(
      true,
    );

    // Deleting the user invalidates their token on the very next call.
    const removed = await request(gateway.app).delete(`/api/admin/users/${userId}`).set(admin);
    expect(removed.status).toBe(204);
    const afterDelete = await request(gateway.app)
      .get("/api/auth/me")
      .set(bearer(token));
    expect(afterDelete.status).toBe(401);

    const missing = await request(gateway.app).delete(`/api/admin/users/${userId}`).set(admin);
    expect(missing.status).toBe(404);
  });

  it("validates input and protects the last admin and own account", async () => {
    const { gateway, tenant } = await setup();
    const admin = bearer(tenant.admin.token);
    const other = await seedTenant(gateway, { slug: "other", name: "Other Ops" });

    const weak = await request(gateway.app)
      .post("/api/admin/users")
      .set(admin)
      .send({ email: "weak@default.test", role: "viewer", password: "short" });
    expect(weak.status).toBe(400);
    expect(weak.body.error).toBe("validation_error");

    const badEmail = await request(gateway.app)
      .post("/api/admin/users")
      .set(admin)
      .send({ email: "not-an-email", role: "viewer", password: STRONG_PASSWORD });
    expect(badEmail.status).toBe(400);

    const badRole = await request(gateway.app)
      .post("/api/admin/users")
      .set(admin)
      .send({ email: "x@default.test", role: "owner", password: STRONG_PASSWORD });
    expect(badRole.status).toBe(400);

    const operatorTry = await request(gateway.app)
      .get("/api/admin/users")
      .set(bearer(tenant.operator.token));
    expect(operatorTry.status).toBe(403);

    const selfDemote = await request(gateway.app)
      .patch(`/api/admin/users/${tenant.admin.user.id}`)
      .set(admin)
      .send({ role: "viewer" });
    expect(selfDemote.status).toBe(400);
    expect(selfDemote.body.error).toBe("cannot_demote_self");

    const selfDelete = await request(gateway.app)
      .delete(`/api/admin/users/${tenant.admin.user.id}`)
      .set(admin);
    expect(selfDelete.status).toBe(400);
    expect(selfDelete.body.error).toBe("cannot_delete_self");

    const emptyPatch = await request(gateway.app)
      .patch(`/api/admin/users/${tenant.viewer.user.id}`)
      .set(admin)
      .send({});
    expect(emptyPatch.status).toBe(400);

    // Cannot touch users from another workspace.
    const crossPatch = await request(gateway.app)
      .patch(`/api/admin/users/${other.viewer.user.id}`)
      .set(admin)
      .send({ role: "admin" });
    expect(crossPatch.status).toBe(404);
    const crossDelete = await request(gateway.app)
      .delete(`/api/admin/users/${other.viewer.user.id}`)
      .set(admin);
    expect(crossDelete.status).toBe(404);

    // Admin role from another workspace is still isolated.
    const otherAdmin = await request(gateway.app)
      .get("/api/admin/users")
      .set(bearer(other.admin.token));
    expect(otherAdmin.body.users).toHaveLength(3);
    expect(
      otherAdmin.body.users.some((u: { workspace_id: string }) => u.workspace_id === tenant.workspace.id),
    ).toBe(false);
  });
});

describe("admin webhook endpoints", () => {
  it("creates, lists, updates, and deletes endpoints without returning secrets", async () => {
    const { gateway, tenant } = await setup();
    const admin = bearer(tenant.admin.token);

    const created = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({
        name: "Mock ERP",
        url: "https://erp.example.test/hooks/vayuops",
        secret: "whsec_super_secret_value",
        site_id: "mundra",
      });
    expect(created.status).toBe(201);
    const endpoint = created.body.endpoint;
    expect(endpoint).toMatchObject({
      name: "Mock ERP",
      url: "https://erp.example.test/hooks/vayuops",
      site_id: "mundra",
      has_secret: true,
      active: true,
    });
    expect(JSON.stringify(created.body)).not.toContain("whsec_super_secret_value");
    expect(endpoint.secret).toBeUndefined();
    expect(endpoint.secret_encrypted).toBeUndefined();

    const row = await gateway.db.get("SELECT * FROM webhook_endpoints WHERE id = ?", [endpoint.id]);
    expect(row).toBeDefined();
    expect(String(row!.secret_encrypted)).toMatch(/^v1\./);
    expect(String(row!.secret_encrypted)).not.toContain("whsec_super_secret_value");

    const list = await request(gateway.app).get("/api/admin/webhook-endpoints").set(admin);
    expect(list.status).toBe(200);
    expect(list.body.endpoints).toHaveLength(1);

    const patched = await request(gateway.app)
      .patch(`/api/admin/webhook-endpoints/${endpoint.id}`)
      .set(admin)
      .send({ name: "ERP prod", active: false, secret: "whsec_rotated_secret_value" });
    expect(patched.status).toBe(200);
    expect(patched.body.endpoint).toMatchObject({ name: "ERP prod", active: false });
    expect(JSON.stringify(patched.body)).not.toContain("whsec_rotated_secret_value");
    const rotated = await gateway.db.get("SELECT secret_encrypted FROM webhook_endpoints WHERE id = ?", [
      endpoint.id,
    ]);
    expect(String(rotated!.secret_encrypted)).not.toBe(String(row!.secret_encrypted));

    // Validation: URL scheme, short secret, unknown fields, empty updates.
    const badUrl = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({ name: "Bad", url: "ftp://example.test/hook", secret: "whsec_super_secret_value" });
    expect(badUrl.status).toBe(400);
    const shortSecret = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({ name: "Bad", url: "https://example.test/hook", secret: "short" });
    expect(shortSecret.status).toBe(400);
    const newlineSecret = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({ name: "Bad", url: "https://example.test/hook", secret: "whsec_value\ninjected" });
    expect(newlineSecret.status).toBe(400);
    const emptyPatch = await request(gateway.app)
      .patch(`/api/admin/webhook-endpoints/${endpoint.id}`)
      .set(admin)
      .send({});
    expect(emptyPatch.status).toBe(400);
    const missing = await request(gateway.app)
      .patch("/api/admin/webhook-endpoints/00000000-0000-4000-8000-000000000000")
      .set(admin)
      .send({ active: true });
    expect(missing.status).toBe(404);

    const operator = await request(gateway.app)
      .get("/api/admin/webhook-endpoints")
      .set(bearer(tenant.operator.token));
    expect(operator.status).toBe(403);

    // Another workspace cannot see or delete the endpoint.
    const other = await seedTenant(gateway, { slug: "other", name: "Other Ops" });
    const otherList = await request(gateway.app)
      .get("/api/admin/webhook-endpoints")
      .set(bearer(other.admin.token));
    expect(otherList.body.endpoints).toEqual([]);
    const otherDelete = await request(gateway.app)
      .delete(`/api/admin/webhook-endpoints/${endpoint.id}`)
      .set(bearer(other.admin.token));
    expect(otherDelete.status).toBe(404);

    const deleted = await request(gateway.app)
      .delete(`/api/admin/webhook-endpoints/${endpoint.id}`)
      .set(admin);
    expect(deleted.status).toBe(204);
    const after = await request(gateway.app).get("/api/admin/webhook-endpoints").set(admin);
    expect(after.body.endpoints).toEqual([]);
  });
  it("maps a missing monitored site foreign key to a 400 error", async () => {
    const { gateway, tenant } = await setup();
    const admin = bearer(tenant.admin.token);
    const fkError = Object.assign(new Error("insert or update violates foreign key constraint"), {
      code: "23503",
    });
    const createSpy = vi.spyOn(gateway.db, "run").mockRejectedValueOnce(fkError);

    const rejected = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({
        name: "Unknown site",
        url: "https://erp.example.test/hooks/vayuops",
        secret: "whsec_super_secret_value",
        site_id: "00000000-0000-4000-8000-000000000000",
      });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe("unknown_site");
    createSpy.mockRestore();

    const created = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({
        name: "Known site",
        url: "https://erp.example.test/hooks/vayuops",
        secret: "whsec_super_secret_value",
        site_id: "mundra",
      });
    expect(created.status).toBe(201);

    const patchSpy = vi.spyOn(gateway.db, "run").mockRejectedValueOnce(fkError);
    const badPatch = await request(gateway.app)
      .patch(`/api/admin/webhook-endpoints/${created.body.endpoint.id}`)
      .set(admin)
      .send({ site_id: "00000000-0000-4000-8000-000000000000" });
    expect(badPatch.status).toBe(400);
    expect(badPatch.body.error).toBe("unknown_site");
    patchSpy.mockRestore();
  });
});

describe("admin feedback export", () => {
  async function seedReviewedRun(
    gateway: Gateway,
    tenant: TestTenant,
    options: {
      decision: "approve" | "edit" | "reject";
      reasonTag: string;
      runId?: string;
      exported?: boolean;
    },
  ): Promise<{ feedbackId: string; runId: string }> {
    const runId = options.runId ?? randomUUID();
    const now = "2026-12-29T09:00:00.000Z";
    await gateway.db.run(
      `INSERT INTO agent_runs
         (id, workspace_id, thread_id, site_id, status, query, severity, summary, model_used,
          pending_interrupt, final_payload, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        tenant.workspace.id,
        `thread-${runId}`,
        "mundra",
        "approved",
        "Check gust risk",
        "high",
        "Severe gusts expected.",
        "gemini-2.5-flash",
        JSON.stringify({ summary: "Severe gusts expected.", severity: "high" }),
        JSON.stringify({ disposition: "approved", summary: "Severe gusts expected." }),
        now,
        now,
        now,
      ],
    );
    const feedback = await insertFeedback(gateway.db, {
      runId,
      reviewerId: tenant.operator.user.id,
      decision: options.decision,
      reasonTag: options.reasonTag as "good",
      notes: "Checked against the SOP",
      editedPayload: options.decision === "edit" ? { edited: { summary: "x" }, diff: { added: [], removed: [], changed: {} } } : null,
    });
    if (options.exported) {
      await gateway.db.run("UPDATE operator_feedback SET exported_to_eval = ? WHERE id = ?", [
        true,
        feedback.id,
      ]);
    }
    return { feedbackId: feedback.id, runId };
  }

  it("streams unexported feedback as JSONL and marks it exported", async () => {
    const { gateway, tenant } = await setup();
    const exportRunId = "11111111-1111-4111-8111-111111111111";
    const { feedbackId: exportId } = await seedReviewedRun(gateway, tenant, {
      decision: "edit",
      reasonTag: "wrong_severity",
      runId: exportRunId,
    });

    const forbidden = await request(gateway.app)
      .get("/api/admin/feedback/export")
      .set(bearer(tenant.operator.token));
    expect(forbidden.status).toBe(403);

    const res = await request(gateway.app)
      .get("/api/admin/feedback/export")
      .set(bearer(tenant.admin.token));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/x-ndjson");
    expect(res.headers["content-disposition"]).toMatch(
      /^attachment; filename="vayuops-feedback-\d{4}-\d{2}-\d{2}\.jsonl"$/,
    );
    const lines = (res.text ?? "").trim().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!);
    expect(record).toMatchObject({
      feedback_id: exportId,
      run_id: exportRunId,
      thread_id: `thread-${exportRunId}`,
      workspace_id: tenant.workspace.id,
      site_id: "mundra",
      query: "Check gust risk",
      model_used: "gemini-2.5-flash",
      decision: "edit",
      reason_tag: "wrong_severity",
      notes: "Checked against the SOP",
      severity: "high",
      summary: "Severe gusts expected.",
    });
    expect(record.edited_payload.diff).toEqual({ added: [], removed: [], changed: {} });
    expect(record.draft).toEqual({ summary: "Severe gusts expected.", severity: "high" });
    expect(record.final).toEqual({ disposition: "approved", summary: "Severe gusts expected." });

    const row = await gateway.db.get("SELECT exported_to_eval FROM operator_feedback WHERE id = ?", [
      exportId,
    ]);
    expect(Number(row!.exported_to_eval)).toBe(1);

    // Second export is empty because the feedback was already exported.
    const second = await request(gateway.app)
      .get("/api/admin/feedback/export")
      .set(bearer(tenant.admin.token));
    expect(second.status).toBe(200);
    expect(second.text).toBe("");
  });

  it("recovers the reviewed draft from trace events when a terminal run cleared pending_interrupt", async () => {
    const { gateway, tenant } = await setup();
    const runId = "22222222-2222-4222-8222-222222222222";
    const now = "2026-12-29T09:30:00.000Z";
    const draft = { summary: "Original draft", severity: "moderate", proposed_actions: [] };
    await gateway.db.run(
      `INSERT INTO agent_runs
         (id, workspace_id, thread_id, site_id, status, query, severity, summary, model_used,
          trace_events, pending_interrupt, final_payload, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        tenant.workspace.id,
        "thread-trace-draft",
        "mundra",
        "approved",
        "Trace draft run",
        "high",
        "Edited summary",
        "gemini-2.5-flash",
        JSON.stringify([
          { seq: 1, type: "node_start", node: "human_approval_gate" },
          { seq: 2, type: "interrupt", payload: draft },
          { seq: 3, type: "final", final_payload: { summary: "Edited summary" } },
        ]),
        null,
        JSON.stringify({ disposition: "edited", summary: "Edited summary" }),
        now,
        now,
        now,
      ],
    );
    await insertFeedback(gateway.db, {
      runId,
      reviewerId: tenant.operator.user.id,
      decision: "edit",
      reasonTag: "wrong_severity",
      notes: "Raised severity",
    });

    const res = await request(gateway.app)
      .get("/api/admin/feedback/export")
      .set(bearer(tenant.admin.token));
    expect(res.status).toBe(200);
    const line = JSON.parse((res.text ?? "").trim());
    expect(line.draft).toEqual(draft);
    expect(line.final).toEqual({ disposition: "edited", summary: "Edited summary" });
  });

  it("scopes exports per workspace and honours the limit", async () => {
    const { gateway, tenant } = await setup();
    const other = await seedTenant(gateway, { slug: "other", name: "Other Ops" });
    const first = await seedReviewedRun(gateway, tenant, {
      decision: "approve",
      reasonTag: "good",
    });
    const second = await seedReviewedRun(gateway, tenant, {
      decision: "reject",
      reasonTag: "unsafe_action",
    });
    expect(second.feedbackId).not.toBe(first.feedbackId);

    const otherExport = await request(gateway.app)
      .get("/api/admin/feedback/export")
      .set(bearer(other.admin.token));
    expect(otherExport.status).toBe(200);
    expect(otherExport.text).toBe("");

    const limited = await request(gateway.app)
      .get("/api/admin/feedback/export?limit=1")
      .set(bearer(tenant.admin.token));
    expect(limited.status).toBe(200);
    expect((limited.text ?? "").trim().split("\n")).toHaveLength(1);
    const record = JSON.parse((limited.text ?? "").trim());
    expect(record.feedback_id).toBe(first.feedbackId);

    // The remaining unexported row is exported on the next call; the already
    // exported row never comes back.
    const rest = await request(gateway.app)
      .get("/api/admin/feedback/export")
      .set(bearer(tenant.admin.token));
    const restLines = (rest.text ?? "").trim().split("\n").filter(Boolean);
    expect(restLines).toHaveLength(1);
    expect(JSON.parse(restLines[0]!).feedback_id).toBe(second.feedbackId);

    const badLimit = await request(gateway.app)
      .get("/api/admin/feedback/export?limit=0")
      .set(bearer(tenant.admin.token));
    expect(badLimit.status).toBe(400);
  });
});
