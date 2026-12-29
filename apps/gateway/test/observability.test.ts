import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import type { Db } from "../src/db.js";
import { latencyStats, nearestRankPercentile } from "../src/services/observability.js";
import { bearer, seedTenant, testEnv, type TestTenant } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

async function setup(now?: Date): Promise<{ gateway: Gateway; tenant: TestTenant }> {
  const gateway = await createGateway(testEnv({ BCRYPT_ROUNDS: "4" }), {
    now: now ? () => now : undefined,
  });
  cleanup.push(gateway.close);
  const tenant = await seedTenant(gateway);
  return { gateway, tenant };
}

describe("latencyStats", () => {
  it("uses nearest-rank percentiles and ignores missing values", () => {
    expect(nearestRankPercentile([], 50)).toBeNull();
    expect(nearestRankPercentile([10], 95)).toBe(10);
    expect(nearestRankPercentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(nearestRankPercentile([10, 20, 30, 40, 50], 95)).toBe(50);
    expect(nearestRankPercentile([10, 20, 30, 40], 50)).toBe(20);
    expect(nearestRankPercentile([10, 20, 30, 40], 95)).toBe(40);

    expect(latencyStats([])).toEqual({ count: 0, p50_ms: null, p95_ms: null, avg_ms: null });
    expect(latencyStats([null, undefined])).toEqual({
      count: 0,
      p50_ms: null,
      p95_ms: null,
      avg_ms: null,
    });
    expect(latencyStats([400, 100, null, 300, 200, 1000])).toEqual({
      count: 5,
      p50_ms: 300,
      p95_ms: 1000,
      avg_ms: 400,
    });
  });
});

async function seedRun(
  db: Db,
  input: {
    workspaceId: string;
    status: string;
    promptTokens?: number;
    completionTokens?: number;
    cost?: number;
    ttftMs?: number | null;
    totalLatencyMs?: number | null;
    createdAt?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const now = input.createdAt ?? new Date().toISOString();
  await db.run(
    `INSERT INTO agent_runs
       (id, workspace_id, thread_id, site_id, status, prompt_tokens, completion_tokens,
        estimated_cost_usd, ttft_ms, total_latency_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.workspaceId,
      `thread-${id}`,
      "mundra",
      input.status,
      input.promptTokens ?? 0,
      input.completionTokens ?? 0,
      input.cost ?? 0,
      input.ttftMs ?? null,
      input.totalLatencyMs ?? null,
      now,
      now,
    ],
  );
  return id;
}

describe("observability summary", () => {
  it("returns zeroed stats for a fresh workspace", async () => {
    const now = new Date("2026-12-29T12:00:00.000Z");
    const { gateway, tenant } = await setup(now);

    const res = await request(gateway.app)
      .get("/api/observability/summary")
      .set(bearer(tenant.viewer.token));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      workspace_id: tenant.workspace.id,
      generated_at: now.toISOString(),
      budget: {
        workspace_id: tenant.workspace.id,
        day_start: "2026-12-29T00:00:00.000Z",
        month_start: "2026-12-01T00:00:00.000Z",
        daily_token_budget: 200_000,
        monthly_token_budget: 2_000_000,
        daily_tokens_used: 0,
        monthly_tokens_used: 0,
        daily_cost_usd: 0,
        monthly_cost_usd: 0,
        daily_runs: 0,
        monthly_runs: 0,
        daily_remaining_tokens: 200_000,
        monthly_remaining_tokens: 2_000_000,
      },
      runs: {
        total: 0,
        by_status: {
          running: 0,
          awaiting_approval: 0,
          approved: 0,
          edited: 0,
          rejected: 0,
          completed: 0,
          failed: 0,
        },
      },
      tokens: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        estimated_cost_usd: 0,
      },
      latency: {
        ttft_ms: { count: 0, p50_ms: null, p95_ms: null, avg_ms: null },
        total_ms: { count: 0, p50_ms: null, p95_ms: null, avg_ms: null },
      },
      feedback: {
        total: 0,
        exported_to_eval: 0,
        pending_export: 0,
        by_decision: { approve: 0, edit: 0, reject: 0 },
        by_reason_tag: {
          bad_retrieval: 0,
          wrong_severity: 0,
          unsafe_action: 0,
          hallucinated_sop: 0,
          good: 0,
        },
      },
      deliveries: {
        total: 0,
        by_status: { pending: 0, delivered: 0, failed: 0, retrying: 0 },
      },
      mock_events: 0,
    });
  });

  it("aggregates runs, tokens, latency, feedback, deliveries, and mock events per workspace", async () => {
    const now = new Date("2026-12-29T12:00:00.000Z");
    const { gateway, tenant } = await setup(now);
    const other = await seedTenant(gateway, { slug: "other", name: "Other Ops" });
    const db = gateway.db;

    // Today's runs (UTC) for the main workspace.
    const run1 = await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "approved",
      promptTokens: 1000,
      completionTokens: 500,
      cost: 0.0015,
      ttftMs: 100,
      totalLatencyMs: 1500,
      createdAt: "2026-12-29T08:00:00.000Z",
    });
    const run2 = await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "approved",
      promptTokens: 2000,
      completionTokens: 100,
      cost: 0.0021,
      ttftMs: 200,
      totalLatencyMs: 2500,
      createdAt: "2026-12-29T09:00:00.000Z",
    });
    const run3 = await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "edited",
      promptTokens: 300,
      completionTokens: 200,
      cost: 0.0007,
      ttftMs: 300,
      totalLatencyMs: 3500,
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const run4 = await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "failed",
      promptTokens: 50,
      completionTokens: 0,
      cost: 0.0001,
      ttftMs: 400,
      createdAt: "2026-12-29T10:30:00.000Z",
    });
    const run5 = await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "awaiting_approval",
      promptTokens: 400,
      completionTokens: 300,
      cost: 0.0009,
      ttftMs: 1000,
      createdAt: "2026-12-29T11:00:00.000Z",
    });
    // Yesterday: counts toward the monthly window but not today's.
    await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "completed",
      promptTokens: 10_000,
      completionTokens: 5_000,
      cost: 0.05,
      ttftMs: 500,
      totalLatencyMs: 5000,
      createdAt: "2026-12-20T08:00:00.000Z",
    });
    // Previous month: only in all-time aggregates, not the monthly budget.
    await seedRun(db, {
      workspaceId: tenant.workspace.id,
      status: "rejected",
      promptTokens: 1000,
      completionTokens: 1000,
      cost: 0.02,
      ttftMs: 700,
      totalLatencyMs: 7000,
      createdAt: "2026-11-30T23:59:59.000Z",
    });
    // Another workspace must not leak into this summary.
    await seedRun(db, {
      workspaceId: other.workspace.id,
      status: "failed",
      promptTokens: 999_999,
      completionTokens: 999_999,
      cost: 99,
      ttftMs: 9999,
      totalLatencyMs: 9999,
      createdAt: "2026-12-29T08:30:00.000Z",
    });

    // Feedback rows on the main workspace runs.
    const feedback = [
      { runId: run1, decision: "approve", reasonTag: "good", exported: true },
      { runId: run2, decision: "edit", reasonTag: "wrong_severity", exported: false },
      { runId: run3, decision: "edit", reasonTag: "wrong_severity", exported: false },
      { runId: run5, decision: "approve", reasonTag: "good", exported: true },
    ];
    for (const row of feedback) {
      await db.run(
        `INSERT INTO operator_feedback
           (id, agent_run_id, reviewer_id, decision, reason_tag, exported_to_eval, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          row.runId,
          tenant.operator.user.id,
          row.decision,
          row.reasonTag,
          row.exported,
          "2026-12-29T11:30:00.000Z",
        ],
      );
    }
    // Feedback on another workspace's run must not leak.
    const otherRun = await seedRun(db, {
      workspaceId: other.workspace.id,
      status: "approved",
      createdAt: "2026-12-29T08:40:00.000Z",
    });
    await db.run(
      `INSERT INTO operator_feedback
         (id, agent_run_id, reviewer_id, decision, reason_tag, exported_to_eval, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), otherRun, other.operator.user.id, "reject", "unsafe_action", false, "2026-12-29T11:00:00.000Z"],
    );

    // Webhook deliveries: two delivered and one failed on the main workspace.
    const endpoint = await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "ERP",
      url: "https://erp.example.test/hook",
      secret: "whsec_observability_secret",
    });
    for (const [index, status] of (["delivered", "delivered", "failed"] as const).entries()) {
      await db.run(
        `INSERT INTO webhook_deliveries
           (id, idempotency_key, agent_run_id, endpoint_id, endpoint_url, payload, status,
            attempts, response_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          `idem-${index}`,
          run1,
          endpoint.id,
          endpoint.url,
          "{}",
          status,
          1,
          status === "delivered" ? 200 : 500,
          "2026-12-29T11:45:00.000Z",
          "2026-12-29T11:45:00.000Z",
        ],
      );
    }

    // Mock receiver events: two attributed to the workspace, one unattributed
    // (invalid signature), and one belonging to the other workspace/run setup.
    for (const workspaceId of [tenant.workspace.id, tenant.workspace.id, null, other.workspace.id]) {
      await db.run(
        `INSERT INTO mock_receiver_events
           (id, workspace_id, endpoint_id, headers, body, signature_valid, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          workspaceId,
          workspaceId === tenant.workspace.id ? endpoint.id : null,
          "{}",
          "{}",
          workspaceId === tenant.workspace.id,
          "2026-12-29T11:50:00.000Z",
        ],
      );
    }

    const res = await request(gateway.app)
      .get("/api/observability/summary")
      .set(bearer(tenant.operator.token));
    expect(res.status).toBe(200);

    // Daily usage counts only the five runs from today.
    expect(res.body.budget).toMatchObject({
      daily_tokens_used: 4850,
      monthly_tokens_used: 4850 + 15_000,
      daily_runs: 5,
      monthly_runs: 6,
      daily_remaining_tokens: 200_000 - 4850,
      monthly_remaining_tokens: 2_000_000 - 19_850,
    });
    expect(res.body.budget.monthly_cost_usd).toBeCloseTo(0.0015 + 0.0021 + 0.0007 + 0.0001 + 0.0009 + 0.05, 6);

    expect(res.body.runs).toEqual({
      total: 7,
      by_status: {
        running: 0,
        awaiting_approval: 1,
        approved: 2,
        edited: 1,
        rejected: 1,
        completed: 1,
        failed: 1,
      },
    });
    expect(res.body.tokens).toEqual({
      prompt_tokens: 14_750,
      completion_tokens: 7_100,
      total_tokens: 21_850,
      estimated_cost_usd: Number((0.0015 + 0.0021 + 0.0007 + 0.0001 + 0.0009 + 0.05 + 0.02).toFixed(6)),
    });
    // ttft values: 100, 200, 300, 400, 500, 700, 1000 -> p50 = 400, p95 = 1000, avg = 457
    expect(res.body.latency.ttft_ms).toEqual({ count: 7, p50_ms: 400, p95_ms: 1000, avg_ms: 457 });
    // total latency: 1500, 2500, 3500, 5000, 7000 -> p50 = 3500, p95 = 7000, avg = 3900
    expect(res.body.latency.total_ms).toEqual({ count: 5, p50_ms: 3500, p95_ms: 7000, avg_ms: 3900 });
    expect(res.body.feedback).toEqual({
      total: 4,
      exported_to_eval: 2,
      pending_export: 2,
      by_decision: { approve: 2, edit: 2, reject: 0 },
      by_reason_tag: {
        bad_retrieval: 0,
        wrong_severity: 2,
        unsafe_action: 0,
        hallucinated_sop: 0,
        good: 2,
      },
    });
    expect(res.body.deliveries).toEqual({
      total: 3,
      by_status: { pending: 0, delivered: 2, failed: 1, retrying: 0 },
    });
    expect(res.body.mock_events).toBe(2);

    // The other workspace only sees its own totals.
    const otherRes = await request(gateway.app)
      .get("/api/observability/summary")
      .set(bearer(other.viewer.token));
    expect(otherRes.status).toBe(200);
    expect(otherRes.body.runs.total).toBe(2);
    expect(otherRes.body.tokens.total_tokens).toBe(1_999_998);
    expect(otherRes.body.feedback.total).toBe(1);
    expect(otherRes.body.feedback.by_decision).toMatchObject({ reject: 1 });
    expect(otherRes.body.mock_events).toBe(1);
    expect(otherRes.body.deliveries.total).toBe(0);

    // Unauthenticated callers are rejected.
    const anonymous = await request(gateway.app).get("/api/observability/summary");
    expect(anonymous.status).toBe(401);
  });
});
