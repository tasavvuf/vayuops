import { describe, expect, it } from "vitest";
import {
  emptyRunStreamState,
  isActivePhase,
  isAwaitingDecision,
  isTerminalPhase,
  mergeTraces,
  runPhaseForStatus,
  runStreamReducer,
  type RunStreamState,
} from "./run-state";
import type {
  AgentDoneFrame,
  AgentFinalPayload,
  AgentInterruptPayload,
  AgentRun,
  AgentTraceEvent,
  WebhookDeliveryResult,
} from "./types";

function trace(seq: number, type: string, extra: Partial<AgentTraceEvent> = {}): AgentTraceEvent {
  return { seq, type, run_id: "run-1", thread_id: "thread-1", ...extra };
}

const interrupt: AgentInterruptPayload = {
  run_id: "run-1",
  thread_id: "thread-1",
  workspace: "default",
  site_id: "site-1",
  site_name: "Mundra Port",
  severity: "high",
  summary: "Hold berth operations.",
  confidence: 0.72,
  proposed_actions: [
    {
      action_index: 0,
      action_type: "flag_route_delay",
      side_effect: "mutating",
      reason: "Gusts above severe threshold.",
      parameters: { route: "INMUN-Mundra" },
    },
  ],
  citations: [],
  uncertainty_notes: [],
  risk_comparison: { pytorch_score: 0.81, rule_baseline_score: 0.6, risk_class: 2 },
  insufficient_sop_evidence: false,
};

const finalPayload = {
  run_id: "run-1",
  thread_id: "thread-1",
  workspace: "default",
  site_id: "site-1",
  site_name: "Mundra Port",
  disposition: "approved",
  severity: "high",
  summary: "Hold berth operations.",
  confidence: 0.72,
  approved_actions: interrupt.proposed_actions,
  proposed_actions: interrupt.proposed_actions,
  citations: [],
  uncertainty_notes: [],
  risk_comparison: interrupt.risk_comparison,
  sop_evidence: { insufficient_sop_evidence: false },
  operator_decision: { decision: "approve", reason_tag: "good", notes: null },
  withheld_mutating_actions: [],
  dropped_citation_ids: [],
  model_used: "gemini-2.5-flash",
  prompt_tokens: 1200,
  completion_tokens: 240,
  estimated_cost_usd: 0.0012,
  ttft_ms: 640,
  total_latency_ms: 5200,
} satisfies AgentFinalPayload;

const delivery: WebhookDeliveryResult = {
  id: "del-1",
  idempotency_key: "run-1:0",
  action_index: 0,
  action_type: "flag_route_delay",
  endpoint_url: "http://localhost:8080/api/mock-erp-webhook",
  status: "delivered",
  attempts: 1,
  response_code: 200,
  last_latency_ms: 42,
  last_error: null,
  delivered_at: "2026-12-30T10:00:00Z",
  skipped: false,
};

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "run-1",
    workspace_id: "ws-1",
    thread_id: "thread-1",
    site_id: "site-1",
    trigger_event_id: null,
    status: "running",
    trigger_reason: null,
    query: null,
    summary: null,
    severity: null,
    model_used: null,
    prompt_tokens: 0,
    completion_tokens: 0,
    estimated_cost_usd: 0,
    ttft_ms: null,
    total_latency_ms: null,
    proposed_actions: [],
    citations: [],
    trace_events: [],
    pending_interrupt: null,
    final_payload: null,
    error: null,
    created_by: "user-1",
    created_at: "2026-12-30T09:59:00Z",
    updated_at: "2026-12-30T09:59:00Z",
    completed_at: null,
    ...overrides,
  };
}

function started(): RunStreamState {
  return runStreamReducer(emptyRunStreamState, { type: "start", at: 1000 });
}

describe("runStreamReducer", () => {
  it("starts clean and records traces sorted by sequence without duplicates", () => {
    let state = started();
    expect(state.phase).toBe("streaming");
    expect(state.startedAt).toBe(1000);

    state = runStreamReducer(state, { type: "trace", event: trace(2, "node_end", { node: "score_risk" }) });
    state = runStreamReducer(state, { type: "trace", event: trace(1, "node_start", { node: "gather_context" }) });
    state = runStreamReducer(state, { type: "trace", event: trace(1, "node_start", { node: "gather_context" }) });
    expect(state.traces.map((t) => t.seq)).toEqual([1, 2]);
    expect(state.runId).toBe("run-1");
    expect(state.threadId).toBe("thread-1");
  });

  it("ignores trace frames from a different run", () => {
    let state = started();
    state = runStreamReducer(state, { type: "trace", event: trace(1, "node_start") });
    state = runStreamReducer(state, {
      type: "trace",
      event: { ...trace(2, "node_start"), run_id: "other-run" },
    });
    expect(state.traces).toHaveLength(1);
  });

  it("captures the interrupt payload, error messages, and final payload from traces", () => {
    let state = started();
    state = runStreamReducer(state, {
      type: "trace",
      event: trace(3, "interrupt", { payload: interrupt }),
    });
    expect(state.interrupt?.summary).toBe("Hold berth operations.");
    expect(state.phase).toBe("streaming");

    state = runStreamReducer(state, {
      type: "trace",
      event: trace(4, "final", { final_payload: finalPayload }),
    });
    expect(state.finalPayload?.disposition).toBe("approved");

    state = runStreamReducer(state, {
      type: "trace",
      event: trace(5, "error", { message: "llm timeout" }),
    });
    expect(state.error).toBe("llm timeout");
  });

  it("moves to awaiting_approval on a done frame and keeps deliveries", () => {
    let state = started();
    state = runStreamReducer(state, {
      type: "trace",
      event: trace(3, "interrupt", { payload: interrupt }),
    });
    const done: AgentDoneFrame = {
      run_id: "run-1",
      thread_id: "thread-1",
      status: "awaiting_approval",
      kind: "interrupted",
      interrupt,
      final_payload: null,
      error: null,
      deliveries: [],
    };
    state = runStreamReducer(state, { type: "done", frame: done, at: 2500 });
    expect(state.phase).toBe("awaiting_approval");
    expect(state.finishedAt).toBe(2500);
    expect(state.interrupt?.run_id).toBe("run-1");
    expect(isAwaitingDecision(state.phase)).toBe(true);
    expect(isTerminalPhase(state.phase)).toBe(true);
  });

  it("records approved status, final payload, and delivery receipts on done", () => {
    let state = started();
    state = runStreamReducer(state, {
      type: "trace",
      event: trace(3, "interrupt", { payload: interrupt }),
    });
    const done: AgentDoneFrame = {
      run_id: "run-1",
      thread_id: "thread-1",
      status: "approved",
      kind: "completed",
      interrupt: null,
      final_payload: finalPayload,
      error: null,
      deliveries: [delivery],
    };
    state = runStreamReducer(state, { type: "done", frame: done, at: 3000 });
    expect(state.phase).toBe("approved");
    expect(state.finalPayload?.disposition).toBe("approved");
    expect(state.deliveries).toEqual([delivery]);
    expect(state.error).toBeNull();
    expect(state.interrupt?.run_id).toBe("run-1");
  });

  it("failed done frames set failed and keep the error", () => {
    const done: AgentDoneFrame = {
      run_id: "run-1",
      thread_id: "thread-1",
      status: "failed",
      kind: "failed",
      interrupt: null,
      final_payload: null,
      error: "ai-service unreachable",
      deliveries: [],
    };
    const state = runStreamReducer(started(), { type: "done", frame: done, at: 10 });
    expect(state.phase).toBe("failed");
    expect(state.error).toBe("ai-service unreachable");
  });

  it("marks reconnecting without dropping traces, then reconciles from a polled run", () => {
    let state = started();
    state = runStreamReducer(state, { type: "trace", event: trace(1, "node_start") });
    state = runStreamReducer(state, { type: "reconnecting", message: "stream dropped" });
    expect(state.phase).toBe("reconnecting");
    expect(state.error).toBe("stream dropped");
    expect(isActivePhase(state.phase)).toBe(true);
    expect(state.traces).toHaveLength(1);

    state = runStreamReducer(state, {
      type: "polled",
      run: makeRun({ status: "running", trace_events: [trace(1, "node_start"), trace(2, "node_end")] }),
      reconnecting: true,
    });
    expect(state.phase).toBe("reconnecting");
    expect(state.traces.map((t) => t.seq)).toEqual([1, 2]);

    state = runStreamReducer(state, {
      type: "polled",
      run: makeRun({
        status: "awaiting_approval",
        pending_interrupt: interrupt,
        trace_events: [trace(2, "node_end", { node: "human_approval_gate" }), trace(3, "interrupt", { payload: interrupt })],
      }),
      reconnecting: true,
      at: 4000,
    });
    expect(state.phase).toBe("awaiting_approval");
    expect(state.interrupt?.summary).toBe("Hold berth operations.");
    expect(state.error).toBeNull();
    expect(state.finishedAt).toBe(4000);

    state = runStreamReducer(state, {
      type: "polled",
      run: makeRun({ status: "approved", final_payload: finalPayload, error: null }),
    });
    expect(state.phase).toBe("approved");
    expect(state.finalPayload?.disposition).toBe("approved");
  });

  it("uses the run created_at when the stream never started a timer and handles failures", () => {
    const state = runStreamReducer(emptyRunStreamState, {
      type: "polled",
      run: makeRun({ status: "failed", error: "graph crashed" }),
      at: 5000,
    });
    expect(state.phase).toBe("failed");
    expect(state.error).toBe("graph crashed");
    expect(state.startedAt).toBe(Date.parse("2026-12-30T09:59:00Z"));
    expect(state.finishedAt).toBe(5000);

    const failed = runStreamReducer(started(), { type: "fail", message: "network down", at: 9 });
    expect(failed.phase).toBe("failed");
    expect(failed.error).toBe("network down");
  });

  it("reset returns the empty state", () => {
    const state = runStreamReducer(started(), { type: "reset" });
    expect(state).toEqual(emptyRunStreamState);
    expect(isAwaitingDecision(state.phase)).toBe(false);
  });
});

describe("helpers", () => {
  it("maps statuses to phases and classifies phases", () => {
    expect(runPhaseForStatus("running")).toBe("streaming");
    expect(runPhaseForStatus("awaiting_approval")).toBe("awaiting_approval");
    expect(runPhaseForStatus("edited")).toBe("edited");
    expect(runPhaseForStatus("completed")).toBe("completed");
    expect(isTerminalPhase("idle")).toBe(false);
    expect(isTerminalPhase("streaming")).toBe(false);
    expect(isTerminalPhase("reconnecting")).toBe(false);
    expect(isTerminalPhase("failed")).toBe(true);
    expect(isActivePhase("streaming")).toBe(true);
    expect(isActivePhase("reconnecting")).toBe(true);
    expect(isActivePhase("awaiting_approval")).toBe(false);
  });

  it("mergeTraces keeps the newer copy of a duplicate sequence number", () => {
    const merged = mergeTraces([trace(1, "node_start", { node: "old" })], [trace(1, "node_start", { node: "new" }), trace(2, "node_end")]);
    expect(merged.map((t) => t.seq)).toEqual([1, 2]);
    expect(merged[0].node).toBe("new");
    expect(mergeTraces(merged, [])).toBe(merged);
  });
});
