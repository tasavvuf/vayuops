import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import { verifyWebhookSignature } from "../src/services/webhook-crypto.js";
import {
  bearer,
  seedTenant,
  startHttpServer,
  testEnv,
  type ReceivedRequest,
  type TestServer,
  type TestTenant,
} from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

const SITE = {
  id: "mundra",
  name: "Mundra Port",
  site_type: "port",
  lat: 22.84,
  lon: 69.7,
  risk_thresholds: {},
  webhook_url: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const ACTIONS = [
  {
    action_index: 0,
    action_type: "flag_route_delay",
    side_effect: "mutating",
    reason: "Gusts exceed the lane limit",
    parameters: { lane: "berth-4", delay_hours: "6" },
  },
  {
    action_index: 1,
    action_type: "recheck_forecast",
    side_effect: "read",
    reason: "Confirm the peak gust window",
    parameters: {},
  },
];

const CITATIONS = [
  {
    chunk_id: "chunk-1",
    document_id: "doc-1",
    document_title: "Cyclone SOP",
    page_num: 3,
    excerpt: "Suspend berth operations when gusts exceed 60 km/h.",
  },
];

const SIDE_EFFECTS: Record<string, "read" | "mutating"> = {
  flag_route_delay: "mutating",
  create_incident_ticket: "mutating",
  dispatch_webhook_alert: "mutating",
  recheck_forecast: "read",
  request_weather_refresh: "read",
};

interface InterruptPayload {
  run_id: string;
  thread_id: string;
  workspace: string;
  site_id: string;
  site_name: string;
  severity: string;
  summary: string;
  confidence: number;
  proposed_actions: Array<Record<string, unknown>>;
  citations: Array<Record<string, unknown>>;
  uncertainty_notes: string[];
  risk_comparison: Record<string, unknown>;
  insufficient_sop_evidence: boolean;
}

function interruptPayload(runId: string, threadId: string, workspace = "default"): InterruptPayload {
  return {
    run_id: runId,
    thread_id: threadId,
    workspace,
    site_id: "mundra",
    site_name: "Mundra Port",
    severity: "high",
    summary: "Severe gusts expected over the evening shift.",
    confidence: 0.82,
    proposed_actions: ACTIONS,
    citations: CITATIONS,
    uncertainty_notes: ["Forecast peak may shift by two hours."],
    risk_comparison: { pytorch_score: 0.78, rule_baseline_score: 0.6 },
    insufficient_sop_evidence: false,
  };
}

type SseFrame = { event: string; data: any };

function parseSse(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (data.length > 0) frames.push({ event, data: JSON.parse(data.join("\n")) });
  }
  return frames;
}

function writeSse(
  res: http.ServerResponse,
  frames: Array<{ event: string; data: unknown }>,
  options: { end?: boolean } = {},
): void {
  if (!res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    });
  }
  for (const frame of frames) {
    res.write(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
  }
  if (options.end !== false) res.end();
}

interface SimOptions {
  sites?: unknown[];
  startMode?: "interrupt" | "truncated" | "upstream-409" | "auto-complete";
  resumeMode?: "normal" | "upstream-409";
  resumeDelayMs?: number;
}

interface SimRun {
  runId: string;
  threadId: string;
  workspace: string;
  interrupt: InterruptPayload;
  snapshot?: Record<string, unknown>;
}

interface Simulator {
  handler: (req: ReceivedRequest, res: http.ServerResponse) => void | Promise<void>;
  runs: Map<string, SimRun>;
  resumeBodies: Array<Record<string, any>>;
  snapshotRequests: string[];
}

function createSimulator(options: SimOptions = {}): Simulator {
  const runs = new Map<string, SimRun>();
  const resumeBodies: Array<Record<string, any>> = [];
  const snapshotRequests: string[] = [];

  const handler = async (req: ReceivedRequest, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url, "http://stub");
    if (req.method === "GET" && url.pathname === "/sites") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(options.sites ?? [SITE]));
      return;
    }
    if (req.method === "POST" && url.pathname === "/agent/runs/stream") {
      if (options.startMode === "upstream-409") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "thread already exists: thread-dup" }));
        return;
      }
      const body = JSON.parse(req.body) as Record<string, any>;
      const runId = String(body.run_id);
      const threadId = String(body.thread_id);
      const interrupt = interruptPayload(runId, threadId, String(body.workspace ?? "default"));
      const simRun: SimRun = {
        runId,
        threadId,
        workspace: interrupt.workspace,
        interrupt,
      };
      runs.set(threadId, simRun);

      if (options.startMode === "truncated") {
        writeSse(
          res,
          [
            {
              event: "trace",
              data: { seq: 1, type: "node_start", run_id: runId, thread_id: threadId, node: "gather_context" },
            },
          ],
          { end: true },
        );
        return;
      }
      if (options.startMode === "auto-complete") {
        const finalPayload = buildFinalPayload(simRun, "auto_completed", null, {});
        writeSse(
          res,
          [
            {
              event: "trace",
              data: { seq: 1, type: "node_start", run_id: runId, thread_id: threadId, node: "finalize_execution" },
            },
            {
              event: "trace",
              data: { seq: 2, type: "final", run_id: runId, thread_id: threadId, final_payload: finalPayload },
            },
            {
              event: "done",
              data: {
                run_id: runId,
                thread_id: threadId,
                status: "completed",
                kind: "completed",
                interrupt: null,
                final_payload: finalPayload,
                error: null,
              },
            },
          ],
          { end: true },
        );
        return;
      }

      writeSse(
        res,
        [
          {
            event: "trace",
            data: {
              seq: 1,
              type: "node_start",
              run_id: runId,
              thread_id: threadId,
              node: "gather_context",
              timestamp: "2026-12-29T10:00:00Z",
            },
          },
          {
            event: "trace",
            data: {
              seq: 2,
              type: "llm_call",
              run_id: runId,
              thread_id: threadId,
              model_used: "gemini-2.5-flash",
              prompt_tokens: 900,
              completion_tokens: 200,
              estimated_cost_usd: 0.0003,
              ttft_ms: 420,
              total_latency_ms: 1500,
            },
          },
          {
            event: "trace",
            data: {
              seq: 3,
              type: "interrupt",
              run_id: runId,
              thread_id: threadId,
              payload: interrupt,
            },
          },
          {
            event: "done",
            data: {
              run_id: runId,
              thread_id: threadId,
              status: "awaiting_approval",
              kind: "interrupted",
              interrupt,
              final_payload: null,
              error: null,
            },
          },
        ],
        { end: true },
      );
      return;
    }
    const resumeMatch = /^\/agent\/runs\/([^/]+)\/resume$/.exec(url.pathname);
    if (req.method === "POST" && resumeMatch) {
      const threadId = decodeURIComponent(resumeMatch[1]!);
      if (options.resumeMode === "upstream-409") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "thread is not awaiting approval" }));
        return;
      }
      const simRun = runs.get(threadId);
      if (!simRun) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: `unknown thread: ${threadId}` }));
        return;
      }
      const body = JSON.parse(req.body) as Record<string, any>;
      resumeBodies.push(body);
      if (options.resumeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.resumeDelayMs));
      }
      const decision = String(body.decision);
      const disposition =
        decision === "approve" ? "approved" : decision === "edit" ? "edited" : "rejected";
      const finalPayload = buildFinalPayload(simRun, disposition, body, simRun.interrupt);
      writeSse(
        res,
        [
          {
            event: "trace",
            data: {
              seq: 1,
              type: "node_start",
              run_id: simRun.runId,
              thread_id: threadId,
              node: "human_approval_gate",
            },
          },
          {
            event: "trace",
            data: {
              seq: 2,
              type: "approval",
              run_id: simRun.runId,
              thread_id: threadId,
              decision,
              reason_tag: body.reason_tag,
              notes: body.notes ?? null,
              edited_fields: body.edited_payload ? Object.keys(body.edited_payload) : [],
            },
          },
          {
            event: "trace",
            data: {
              seq: 3,
              type: "final",
              run_id: simRun.runId,
              thread_id: threadId,
              disposition,
              final_payload: finalPayload,
            },
          },
          {
            event: "done",
            data: {
              run_id: simRun.runId,
              thread_id: threadId,
              status: disposition,
              kind: "completed",
              interrupt: null,
              final_payload: finalPayload,
              error: null,
            },
          },
        ],
        { end: true },
      );
      return;
    }
    const snapshotMatch = /^\/agent\/runs\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && snapshotMatch) {
      const threadId = decodeURIComponent(snapshotMatch[1]!);
      snapshotRequests.push(threadId);
      const simRun = runs.get(threadId);
      if (!simRun) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: `unknown thread: ${threadId}` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          simRun.snapshot ?? {
            thread_id: threadId,
            run_id: simRun.runId,
            status: simRun.snapshot === undefined ? "awaiting_approval" : simRun.snapshot.status,
            site_id: "mundra",
            interrupt: simRun.interrupt,
            final_payload: null,
            trace_events: [],
          },
        ),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: `unhandled stub route ${req.method} ${url.pathname}` }));
  };

  return { handler, runs, resumeBodies, snapshotRequests };
}

function buildFinalPayload(
  simRun: SimRun,
  disposition: string,
  body: Record<string, any> | null,
  interrupt: InterruptPayload | Record<string, never>,
): Record<string, unknown> {
  const base = interrupt as InterruptPayload;
  let summary = base.summary ?? "";
  let severity = base.severity ?? "low";
  let confidence = base.confidence ?? 0.5;
  let actions = base.proposed_actions ?? [];
  let citations = base.citations ?? [];
  let notes = base.uncertainty_notes ?? [];
  const decision = body?.decision ?? null;
  const edit = decision === "edit" ? body?.edited_payload : null;
  if (edit) {
    if (edit.summary !== undefined) summary = edit.summary;
    if (edit.severity !== undefined) severity = edit.severity;
    if (edit.confidence !== undefined) confidence = edit.confidence;
    if (edit.recommended_actions !== undefined) {
      actions = (edit.recommended_actions as Array<Record<string, any>>).map((action, index) => ({
        action_index: index,
        action_type: action.action_type,
        side_effect: SIDE_EFFECTS[action.action_type],
        reason: action.reason,
        parameters: action.parameters ?? {},
      }));
    }
    if (edit.citations !== undefined) {
      citations = (edit.citations as string[]).map((chunkId) => ({
        chunk_id: chunkId,
        document_id: "doc-1",
        document_title: "Cyclone SOP",
        excerpt: "cited",
      }));
    }
    if (edit.uncertainty_notes !== undefined) notes = edit.uncertainty_notes;
  }
  return {
    run_id: simRun.runId,
    thread_id: simRun.threadId,
    workspace: simRun.workspace,
    site_id: "mundra",
    site_name: "Mundra Port",
    disposition,
    severity,
    summary,
    confidence,
    approved_actions: disposition === "rejected" ? [] : actions,
    proposed_actions: actions,
    citations,
    uncertainty_notes: notes,
    risk_comparison: base.risk_comparison ?? {},
    sop_evidence: { insufficient_sop_evidence: false },
    operator_decision: decision
      ? { decision, reason_tag: body?.reason_tag ?? null, notes: body?.notes ?? null }
      : null,
    withheld_mutating_actions: [],
    dropped_citation_ids: [],
    model_used: "gemini-2.5-flash",
    prompt_tokens: 1200,
    completion_tokens: 300,
    estimated_cost_usd: 0.00045,
    ttft_ms: 350,
    total_latency_ms: 1800,
  };
}

async function setup(
  options: SimOptions = {},
  env: Record<string, string> = {},
): Promise<{ gateway: Gateway; tenant: TestTenant; server: TestServer; simulator: Simulator }> {
  const simulator = createSimulator(options);
  const server = await startHttpServer(simulator.handler);
  cleanup.push(server.close);
  const gateway = await createGateway(
    testEnv({ AI_SERVICE_URL: server.url, BCRYPT_ROUNDS: "4", ...env }),
  );
  cleanup.push(gateway.close);
  const tenant = await seedTenant(gateway);
  return { gateway, tenant, server, simulator };
}

async function startRun(
  gateway: Gateway,
  token: string,
  body: Record<string, unknown> = { site_id: "mundra", query: "Check gust risk" },
): Promise<{ runId: string; frames: SseFrame[]; text: string; response: request.Response }> {
  const response = await request(gateway.app)
    .post("/api/runs")
    .set(bearer(token))
    .send(body);
  expect(response.status).toBe(200);
  const text = response.text ?? "";
  const frames = parseSse(text);
  const done = frames.find((frame) => frame.event === "done");
  expect(done).toBeDefined();
  return { runId: String(done!.data.run_id), frames, text, response };
}

describe("agent run streaming", () => {
  it("streams trace frames, pauses for approval, and persists the interrupt", async () => {
    const { gateway, tenant, server } = await setup();
    const { runId, frames, response } = await startRun(gateway, tenant.operator.token);

    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers["cache-control"]).toContain("no-cache");
    const traceTypes = frames.filter((f) => f.event === "trace").map((f) => f.data.type);
    expect(traceTypes).toEqual(["node_start", "llm_call", "interrupt"]);
    const done = frames.find((f) => f.event === "done")!;
    expect(done.data).toMatchObject({
      run_id: runId,
      status: "awaiting_approval",
      kind: "interrupted",
      deliveries: [],
    });
    expect(done.data.interrupt.proposed_actions).toHaveLength(2);

    // Upstream got the gateway run id, thread id, workspace slug, and query.
    const upstreamBody = JSON.parse(server.requests.find((r) => r.url === "/agent/runs/stream")!.body);
    expect(upstreamBody).toMatchObject({
      run_id: runId,
      thread_id: done.data.thread_id,
      workspace: "default",
      site_id: "mundra",
      trigger_event_id: null,
      trigger_reason: null,
      query: "Check gust risk",
    });

    const list = await request(gateway.app)
      .get("/api/runs?status=awaiting_approval")
      .set(bearer(tenant.viewer.token));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.limit).toBe(20);
    expect(list.body.offset).toBe(0);
    const listed = list.body.runs[0];
    expect(listed).toMatchObject({
      id: runId,
      status: "awaiting_approval",
      severity: "high",
      summary: "Severe gusts expected over the evening shift.",
      model_used: "gemini-2.5-flash",
      prompt_tokens: 900,
      completion_tokens: 200,
      ttft_ms: 420,
      total_latency_ms: 1500,
      created_by: tenant.operator.user.id,
    });
    expect(listed.trace_events).toBeUndefined();
    expect(listed.final_payload).toBeUndefined();
    expect(listed.pending_interrupt.severity).toBe("high");

    const detail = await request(gateway.app)
      .get(`/api/runs/${runId}`)
      .set(bearer(tenant.viewer.token));
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe("awaiting_approval");
    expect(detail.body.pending_interrupt.proposed_actions[0].action_type).toBe("flag_route_delay");
    expect(detail.body.trace_events.map((e: { type: string }) => e.type)).toEqual([
      "node_start",
      "llm_call",
      "interrupt",
    ]);
    expect(detail.body.completed_at).toBeNull();
    expect(detail.body.final_payload).toBeNull();

    const deliveries = await request(gateway.app)
      .get(`/api/runs/${runId}/deliveries`)
      .set(bearer(tenant.viewer.token));
    expect(deliveries.status).toBe(200);
    expect(deliveries.body).toEqual({ deliveries: [] });
  });

  it("approves a paused run, records feedback, and delivers a signed idempotent webhook", async () => {
    const { gateway, tenant, server, simulator } = await setup();
    const hook = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    cleanup.push(hook.close);
    const secret = "whsec_approval_test_secret";
    await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Mock ERP",
      url: hook.url,
      secret,
    });

    const { runId } = await startRun(gateway, tenant.operator.token);
    const decision = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({ decision: "approve", reason_tag: "good", notes: "  Looks right  " });
    expect(decision.status).toBe(200);
    expect(decision.headers["content-type"]).toContain("text/event-stream");
    const frames = parseSse(decision.text ?? "");
    expect(frames.filter((f) => f.event === "trace").map((f) => f.data.type)).toEqual([
      "node_start",
      "approval",
      "final",
    ]);
    const done = frames.find((f) => f.event === "done")!;
    expect(done.data.status).toBe("approved");
    expect(done.data.interrupt).toBeNull();
    expect(done.data.deliveries).toHaveLength(1);
    expect(done.data.deliveries[0]).toMatchObject({
      action_index: 0,
      action_type: "flag_route_delay",
      status: "delivered",
      attempts: 1,
      response_code: 200,
      skipped: false,
    });

    // The gateway sent only the fields the AI resume endpoint accepts.
    expect(simulator.resumeBodies).toEqual([
      { decision: "approve", reason_tag: "good", notes: "Looks right" },
    ]);

    const detail = await request(gateway.app)
      .get(`/api/runs/${runId}`)
      .set(bearer(tenant.viewer.token));
    expect(detail.body).toMatchObject({ status: "approved", pending_interrupt: null });
    expect(detail.body.final_payload.operator_decision).toEqual({
      decision: "approve",
      reason_tag: "good",
      notes: "Looks right",
    });
    expect(detail.body.completed_at).toEqual(expect.any(String));
    expect(detail.body.prompt_tokens).toBe(1200);
    expect(detail.body.completion_tokens).toBe(300);
    expect(detail.body.estimated_cost_usd).toBe(0.00045);

    const feedbackRows = await gateway.db.all("SELECT * FROM operator_feedback");
    expect(feedbackRows).toHaveLength(1);
    expect(feedbackRows[0]).toMatchObject({
      agent_run_id: runId,
      reviewer_id: tenant.operator.user.id,
      decision: "approve",
      reason_tag: "good",
      edited_payload: null,
      notes: "Looks right",
      exported_to_eval: 0,
    });

    // Exactly one mutating action is delivered; the read-only recheck is not.
    expect(hook.requests).toHaveLength(1);
    const hookRequest = hook.requests[0]!;
    const timestamp = String(hookRequest.headers["x-vayuops-timestamp"]);
    const signature = String(hookRequest.headers["x-vayuops-signature"]);
    expect(
      verifyWebhookSignature(secret, timestamp, hookRequest.body, signature),
    ).toBe(true);
    const payload = JSON.parse(hookRequest.body);
    expect(payload).toMatchObject({
      event: "action.approved",
      run_id: runId,
      thread_id: done.data.thread_id,
      workspace: "default",
      site_id: "mundra",
      site_name: "Mundra Port",
      severity: "high",
      disposition: "approved",
      action: {
        action_index: 0,
        action_type: "flag_route_delay",
        side_effect: "mutating",
        parameters: { lane: "berth-4", delay_hours: "6" },
      },
      operator_decision: { decision: "approve", reason_tag: "good", notes: "Looks right" },
    });
    expect(payload.idempotency_key).toBe(done.data.deliveries[0].idempotency_key);
    expect(hookRequest.headers["x-vayuops-idempotency-key"]).toBe(payload.idempotency_key);

    const deliveries = await request(gateway.app)
      .get(`/api/runs/${runId}/deliveries`)
      .set(bearer(tenant.viewer.token));
    expect(deliveries.body.deliveries).toHaveLength(1);
    expect(deliveries.body.deliveries[0]).toMatchObject({
      status: "delivered",
      attempts: 1,
      response_code: 200,
      idempotency_key: payload.idempotency_key,
    });

    // Re-dispatching the same run is a no-op.
    const replay = await gateway.webhooks.dispatchForRun({
      run: {
        id: runId,
        thread_id: String(done.data.thread_id),
        workspace_id: tenant.workspace.id,
        site_id: "mundra",
      },
      finalPayload: detail.body.final_payload,
      workspaceSlug: "default",
    });
    expect(replay).toHaveLength(1);
    expect(replay[0]!.skipped).toBe(true);
    expect(hook.requests).toHaveLength(1);

    // A second decision on the finalized run is rejected with 409.
    const again = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({ decision: "approve", reason_tag: "good" });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("run_not_awaiting_approval");
    expect(simulator.resumeBodies).toHaveLength(1);
    expect(server.requests.some((r) => r.url.endsWith("/resume"))).toBe(true);
  });

  it("edits a plan, forwards the edit payload, and stores the normalized diff", async () => {
    const { gateway, tenant, simulator } = await setup();
    const hook = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    cleanup.push(hook.close);
    await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Mock ERP",
      url: hook.url,
      secret: "whsec_edit_test_secret",
    });
    const { runId } = await startRun(gateway, tenant.operator.token);

    const edited = {
      summary: "Port closure likely through the night shift.",
      severity: "critical",
      recommended_actions: [
        {
          action_type: "flag_route_delay",
          reason: "Close berth 4 for high gusts",
          parameters: { lane: "berth-4", delay_hours: "12" },
        },
        {
          action_type: "create_incident_ticket",
          reason: "Track the closure with the duty manager",
          parameters: { priority: "P1" },
        },
      ],
    };
    const decision = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({
        decision: "edit",
        reason_tag: "wrong_severity",
        edited_payload: edited,
        notes: "Escalated to critical",
      });
    expect(decision.status).toBe(200);
    const frames = parseSse(decision.text ?? "");
    const done = frames.find((f) => f.event === "done")!;
    expect(done.data.status).toBe("edited");
    expect(done.data.final_payload.severity).toBe("critical");
    expect(done.data.deliveries).toHaveLength(2);
    expect(done.data.deliveries.map((d: { action_type: string }) => d.action_type)).toEqual([
      "flag_route_delay",
      "create_incident_ticket",
    ]);
    expect(
      new Set(done.data.deliveries.map((d: { idempotency_key: string }) => d.idempotency_key)).size,
    ).toBe(2);

    expect(simulator.resumeBodies[0]).toEqual({
      decision: "edit",
      reason_tag: "wrong_severity",
      notes: "Escalated to critical",
      edited_payload: {
        summary: edited.summary,
        severity: "critical",
        recommended_actions: [
          {
            action_type: "flag_route_delay",
            reason: "Close berth 4 for high gusts",
            parameters: { lane: "berth-4", delay_hours: "12" },
          },
          {
            action_type: "create_incident_ticket",
            reason: "Track the closure with the duty manager",
            parameters: { priority: "P1" },
          },
        ],
      },
    });
    expect(hook.requests).toHaveLength(2);
    expect(hook.requests.map((r) => JSON.parse(r.body).action.action_type)).toEqual([
      "flag_route_delay",
      "create_incident_ticket",
    ]);

    const rows = await gateway.db.all("SELECT * FROM operator_feedback");
    expect(rows).toHaveLength(1);
    const stored = JSON.parse(String(rows[0]!.edited_payload));
    expect(stored.edited).toMatchObject({
      summary: edited.summary,
      severity: "critical",
    });
    expect(stored.diff).toEqual({
      added: ["actions:create_incident_ticket"],
      removed: ["actions:recheck_forecast"],
      changed: {
        summary: {
          from: "Severe gusts expected over the evening shift.",
          to: "Port closure likely through the night shift.",
        },
        severity: { from: "high", to: "critical" },
      },
    });
    expect(rows[0]).toMatchObject({
      decision: "edit",
      reason_tag: "wrong_severity",
      notes: "Escalated to critical",
    });
  });

  it("rejects a plan without dispatching webhooks", async () => {
    const { gateway, tenant } = await setup();
    const hook = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    cleanup.push(hook.close);
    await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Mock ERP",
      url: hook.url,
      secret: "whsec_reject_test_secret",
    });
    const { runId } = await startRun(gateway, tenant.operator.token);

    const decision = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({ decision: "reject", reason_tag: "unsafe_action", notes: "Wait for the next forecast" });
    expect(decision.status).toBe(200);
    const done = parseSse(decision.text ?? "").find((f) => f.event === "done")!;
    expect(done.data.status).toBe("rejected");
    expect(done.data.deliveries).toEqual([]);
    expect(done.data.final_payload.approved_actions).toEqual([]);
    expect(hook.requests).toHaveLength(0);

    const rows = await gateway.db.all("SELECT * FROM operator_feedback");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      decision: "reject",
      reason_tag: "unsafe_action",
      notes: "Wait for the next forecast",
      edited_payload: null,
    });
    const detail = await request(gateway.app)
      .get(`/api/runs/${runId}`)
      .set(bearer(tenant.viewer.token));
    expect(detail.body.status).toBe("rejected");
    expect(detail.body.pending_interrupt).toBeNull();
  });

  it("validates decision payloads and roles before opening a stream", async () => {
    const { gateway, tenant, simulator } = await setup();
    const { runId } = await startRun(gateway, tenant.operator.token);

    const viewer = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.viewer.token))
      .send({ decision: "approve", reason_tag: "good" });
    expect(viewer.status).toBe(403);

    const missingEdit = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({ decision: "edit", reason_tag: "wrong_severity" });
    expect(missingEdit.status).toBe(400);
    expect(missingEdit.body.error).toBe("validation_error");
    expect(missingEdit.body.issues[0].path).toBe("edited_payload");

    const editOnApprove = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({
        decision: "approve",
        reason_tag: "good",
        edited_payload: { summary: "Nope" },
      });
    expect(editOnApprove.status).toBe(400);

    const emptyEdit = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({ decision: "edit", reason_tag: "good", edited_payload: {} });
    expect(emptyEdit.status).toBe(400);
    expect(emptyEdit.body.issues[0].message).toContain("at least one field");

    const badAction = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({
        decision: "edit",
        reason_tag: "unsafe_action",
        edited_payload: {
          recommended_actions: [{ action_type: "drop_database", reason: "x", parameters: {} }],
        },
      });
    expect(badAction.status).toBe(400);

    const wrongSideEffect = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({
        decision: "edit",
        reason_tag: "unsafe_action",
        edited_payload: {
          recommended_actions: [
            {
              action_type: "flag_route_delay",
              reason: "x",
              parameters: {},
              side_effect: "read",
            },
          ],
        },
      });
    expect(wrongSideEffect.status).toBe(400);
    expect(wrongSideEffect.body.issues[0].message).toContain("flag_route_delay is a mutating");

    // None of the invalid attempts reached the AI service.
    expect(simulator.resumeBodies).toHaveLength(0);
    const detail = await request(gateway.app)
      .get(`/api/runs/${runId}`)
      .set(bearer(tenant.viewer.token));
    expect(detail.body.status).toBe("awaiting_approval");
  });

  it("blocks viewers, unknown sites, malformed input, and missing runs", async () => {
    const { gateway, tenant, simulator } = await setup();
    const auth = bearer(tenant.operator.token);

    const viewerTokens = await request(gateway.app)
      .post("/api/runs")
      .set(bearer(tenant.viewer.token))
      .send({ site_id: "mundra" });
    expect(viewerTokens.status).toBe(403);

    const invalid = await request(gateway.app).post("/api/runs").set(auth).send({});
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe("validation_error");

    const unknownField = await request(gateway.app)
      .post("/api/runs")
      .set(auth)
      .send({ site_id: "mundra", approved: true });
    expect(unknownField.status).toBe(400);

    const unknownSite = await request(gateway.app)
      .post("/api/runs")
      .set(auth)
      .send({ site_id: "ghost" });
    expect(unknownSite.status).toBe(404);
    expect(unknownSite.body.error).toBe("unknown_site");

    const badUuid = await request(gateway.app)
      .get("/api/runs/not-a-uuid")
      .set(bearer(tenant.viewer.token));
    expect(badUuid.status).toBe(400);

    const missing = await request(gateway.app)
      .get("/api/runs/00000000-0000-4000-8000-000000000000")
      .set(bearer(tenant.viewer.token));
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("run_not_found");

    const badStatus = await request(gateway.app)
      .get("/api/runs?status=sleeping")
      .set(bearer(tenant.viewer.token));
    expect(badStatus.status).toBe(400);

    const rows = await gateway.db.all("SELECT * FROM agent_runs");
    expect(rows).toHaveLength(0);
    expect(simulator.runs.size).toBe(0);
  });

  it("isolates runs between workspaces", async () => {
    const { gateway, tenant } = await setup();
    const { runId } = await startRun(gateway, tenant.operator.token);
    const other = await seedTenant(gateway, { slug: "other", name: "Other Ops" });

    const detail = await request(gateway.app)
      .get(`/api/runs/${runId}`)
      .set(bearer(other.viewer.token));
    expect(detail.status).toBe(404);

    const decision = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(other.operator.token))
      .send({ decision: "approve", reason_tag: "good" });
    expect(decision.status).toBe(404);

    const list = await request(gateway.app)
      .get("/api/runs")
      .set(bearer(other.viewer.token));
    expect(list.body.total).toBe(0);
    expect(list.body.runs).toEqual([]);
  });

  it("enforces the workspace token budget before creating a run", async () => {
    const { gateway, tenant, simulator } = await setup();
    const now = new Date().toISOString();
    await gateway.db.run(
      `INSERT INTO agent_runs
         (id, workspace_id, thread_id, site_id, status, prompt_tokens, completion_tokens,
          estimated_cost_usd, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "00000000-0000-4000-8000-000000000001",
        tenant.workspace.id,
        "seed-thread",
        "mundra",
        "failed",
        150_000,
        60_000,
        0.1,
        now,
        now,
      ],
    );

    const res = await request(gateway.app)
      .post("/api/runs")
      .set(bearer(tenant.operator.token))
      .send({ site_id: "mundra" });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("budget_exceeded");
    expect(res.body.issues).toMatchObject({ limit: "daily" });

    const rows = await gateway.db.all("SELECT id FROM agent_runs");
    expect(rows).toHaveLength(1);
    expect(simulator.runs.size).toBe(0);
  });

  it("auto-completes runs without mutation actions and still streams done", async () => {
    const { gateway, tenant } = await setup({ startMode: "auto-complete" });
    const { frames, runId } = await startRun(gateway, tenant.operator.token, { site_id: "mundra" });
    const done = frames.find((f) => f.event === "done")!;
    expect(done.data.status).toBe("completed");
    expect(done.data.deliveries).toEqual([]);
    const detail = await request(gateway.app)
      .get(`/api/runs/${runId}`)
      .set(bearer(tenant.viewer.token));
    expect(detail.body.status).toBe("completed");
    expect(detail.body.pending_interrupt).toBeNull();
  });
});

describe("upstream failures", () => {
  it("returns a JSON error and marks the run failed when the AI service rejects start", async () => {
    const { gateway, tenant } = await setup({ startMode: "upstream-409" });
    const res = await request(gateway.app)
      .post("/api/runs")
      .set(bearer(tenant.operator.token))
      .send({ site_id: "mundra" });
    expect(res.status).toBe(409);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body).toEqual({ error: "conflict", detail: "thread already exists: thread-dup" });
    const rows = await gateway.db.all("SELECT status, error FROM agent_runs");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: "thread already exists: thread-dup" });
  });

  it("rejects a second decision while the first is still streaming", async () => {
    const { gateway, tenant, simulator } = await setup({ resumeDelayMs: 200 });
    const { runId } = await startRun(gateway, tenant.operator.token);
    const decisionPath = `/api/runs/${runId}/decision`;

    const firstPromise = new Promise<request.Response>((resolve, reject) => {
      request(gateway.app)
        .post(decisionPath)
        .set(bearer(tenant.operator.token))
        .send({ decision: "approve", reason_tag: "good" })
        .end((error, response) => {
          if (error) reject(error);
          else resolve(response);
        });
    });
    const deadline = Date.now() + 1000;
    while (simulator.resumeBodies.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(simulator.resumeBodies).toHaveLength(1);

    const second = await request(gateway.app)
      .post(decisionPath)
      .set(bearer(tenant.operator.token))
      .send({ decision: "reject", reason_tag: "wrong_severity" });
    expect(second.status).toBe(409);
    expect(second.body).toEqual({
      error: "decision_in_progress",
      detail: "another decision is already being processed for this run",
    });

    const first = await firstPromise;
    expect(first.status).toBe(200);
    const done = parseSse(first.text ?? "").find((frame) => frame.event === "done");
    expect(done?.data.status).toBe("approved");
    expect(simulator.resumeBodies).toHaveLength(1);
    const row = await gateway.db.get("SELECT status FROM agent_runs WHERE id = ?", [runId]);
    expect(row?.status).toBe("approved");
    const feedback = await gateway.db.all("SELECT decision FROM operator_feedback");
    expect(feedback).toEqual([{ decision: "approve" }]);
  });

  it("returns 409 JSON when the AI service refuses to resume", async () => {
    const { gateway, tenant, simulator } = await setup({ resumeMode: "upstream-409" });
    const { runId } = await startRun(gateway, tenant.operator.token);
    const res = await request(gateway.app)
      .post(`/api/runs/${runId}/decision`)
      .set(bearer(tenant.operator.token))
      .send({ decision: "approve", reason_tag: "good" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "conflict",
      detail: "thread is not awaiting approval",
    });
    const feedback = await gateway.db.all("SELECT * FROM operator_feedback");
    expect(feedback).toHaveLength(0);
    expect(simulator.resumeBodies).toHaveLength(0);
    const row = await gateway.db.get("SELECT status, error FROM agent_runs WHERE id = ?", [runId]);
    expect(row).toMatchObject({ status: "failed", error: "thread is not awaiting approval" });
  });

  it("synthesizes a failed done frame when the upstream stream ends without one", async () => {
    const { gateway, tenant } = await setup({ startMode: "truncated" });
    const { frames, runId } = await startRun(gateway, tenant.operator.token);
    expect(frames.filter((f) => f.event === "trace")).toHaveLength(1);
    const done = frames.find((f) => f.event === "done")!;
    expect(done.data).toMatchObject({
      run_id: runId,
      status: "failed",
      error: "ai-service stream ended without a done frame",
      deliveries: [],
    });
    const row = await gateway.db.get("SELECT status, error FROM agent_runs WHERE id = ?", [runId]);
    expect(row).toMatchObject({
      status: "failed",
      error: "ai-service stream ended without a done frame",
    });
  });

  it("returns 503 when the AI service is unreachable and records the failed run", async () => {
    const gateway = await createGateway(testEnv({ AI_SERVICE_URL: "http://127.0.0.1:1", BCRYPT_ROUNDS: "4" }));
    cleanup.push(gateway.close);
    const tenant = await seedTenant(gateway);
    const res = await request(gateway.app)
      .post("/api/runs")
      .set(bearer(tenant.operator.token))
      .send({ site_id: "mundra" });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("ai_service_unavailable");
  });
});

describe("client disconnect handling", () => {
  it("reconciles an interrupted checkpoint when the browser disconnects mid-stream", async () => {
    let streamStarted: (() => void) | null = null;
    const streamOpened = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    let capturedBody: Record<string, any> | null = null;
    const stub = await startHttpServer((req, res) => {
      const url = new URL(req.url, "http://stub");
      if (url.pathname === "/sites") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([SITE]));
        return;
      }
      if (url.pathname === "/agent/runs/stream") {
        const body = JSON.parse(req.body) as Record<string, any>;
        capturedBody = body;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write('event: trace\ndata: {"seq":1,"type":"node_start","node":"gather_context"}\n\n');
        streamStarted?.();
        // Stay open; the client will disconnect before the interrupt arrives.
        res.on("close", () => undefined);
        return;
      }
      const snapshot = /^\/agent\/runs\/([^/]+)$/.exec(url.pathname);
      if (snapshot && capturedBody) {
        const interrupt = interruptPayload(
          String(capturedBody.run_id),
          String(capturedBody.thread_id),
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            thread_id: interrupt.thread_id,
            run_id: interrupt.run_id,
            status: "awaiting_approval",
            site_id: "mundra",
            interrupt,
            final_payload: null,
            trace_events: [],
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });
    cleanup.push(stub.close);

    const gateway = await createGateway(
      testEnv({ AI_SERVICE_URL: stub.url, BCRYPT_ROUNDS: "4" }),
    );
    const tenant = await seedTenant(gateway);
    const server = gateway.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await gateway.close();
    });
    const port = (server.address() as AddressInfo).port;

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/runs",
          method: "POST",
          headers: {
            authorization: `Bearer ${tenant.operator.token}`,
            "content-type": "application/json",
          },
        },
        (res) => {
          res.once("data", () => {
            res.destroy();
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", (error) => {
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
      });
      req.end(JSON.stringify({ site_id: "mundra" }));
    });
    await streamOpened;

    // Wait for the gateway to reconcile with the stub snapshot and persist.
    let row: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      row = await gateway.db.get("SELECT * FROM agent_runs LIMIT 1");
      if (row && row.status === "awaiting_approval") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(row).not.toBeNull();
    expect(row).toMatchObject({ status: "awaiting_approval" });
    expect(JSON.parse(String(row!.pending_interrupt)).severity).toBe("high");
  });
});
