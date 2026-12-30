import { describe, expect, it } from "vitest";
import {
  deriveFallbackStats,
  deriveModelUsage,
  deriveRiskLiveStats,
  riskScatterPoints,
} from "./observability";
import type { AgentRun, AgentRunListItem, RiskPrediction } from "./types";

function runSummary(partial: Partial<AgentRunListItem>): AgentRunListItem {
  return {
    id: "run-1",
    workspace_id: "ws-1",
    thread_id: "thread-1",
    site_id: "site-1",
    trigger_event_id: null,
    status: "completed",
    trigger_reason: null,
    query: null,
    summary: null,
    severity: null,
    model_used: "gemini-3.8-flash",
    prompt_tokens: 100,
    completion_tokens: 50,
    estimated_cost_usd: 0.001,
    ttft_ms: 200,
    total_latency_ms: 1200,
    proposed_actions: [],
    citations: [],
    pending_interrupt: null,
    error: null,
    created_by: null,
    created_at: "2026-12-30T10:00:00Z",
    updated_at: "2026-12-30T10:00:10Z",
    completed_at: "2026-12-30T10:00:10Z",
    ...partial,
  };
}

function detailedRun(partial: Partial<AgentRun>): AgentRun {
  return {
    ...runSummary({}),
    trace_events: [],
    final_payload: null,
    ...partial,
  };
}

function prediction(partial: Partial<RiskPrediction>): RiskPrediction {
  return {
    id: "pred-1",
    site_id: "site-1",
    model_version: "risk_mlp_v1",
    pytorch_score: 0.6,
    rule_baseline_score: 0.5,
    risk_class: 1,
    confidence: 0.7,
    top_contributing_features: [],
    created_at: "2026-12-30T10:00:00Z",
    ...partial,
  };
}

describe("deriveModelUsage", () => {
  it("groups runs by model and computes shares", () => {
    const rows = deriveModelUsage([
      runSummary({ id: "a", model_used: "gemini-3.8-flash" }),
      runSummary({ id: "b", model_used: "gpt-5.4-mini" }),
      runSummary({ id: "c", model_used: "gemini-3.8-flash", prompt_tokens: 0 }),
      runSummary({ id: "d", model_used: null }),
    ]);
    expect(rows.map((row) => row.model)).toEqual(["gemini-3.8-flash", "gpt-5.4-mini"]);
    expect(rows[0].runs).toBe(2);
    expect(rows[0].share).toBeCloseTo(2 / 3);
    expect(rows[1].runs).toBe(1);
    expect(rows[0].tokens).toBe(200);
  });

  it("returns an empty list when no run recorded a model", () => {
    expect(deriveModelUsage([runSummary({ model_used: null })])).toEqual([]);
  });
});

describe("deriveFallbackStats", () => {
  it("counts fallback runs, events, and target models from trace events", () => {
    const stats = deriveFallbackStats([
      detailedRun({
        id: "r1",
        trace_events: [
          { seq: 1, type: "llm_call", run_id: "r1", thread_id: "t1" },
          {
            seq: 2,
            type: "llm_fallback",
            run_id: "r1",
            thread_id: "t1",
            to_model: "gpt-5.4-mini",
            reason: "rate_limit",
          },
        ],
      }),
      detailedRun({ id: "r2", trace_events: [] }),
      detailedRun({ id: "r3", model_used: null, trace_events: [] }),
    ]);
    expect(stats.inspectedRuns).toBe(3);
    expect(stats.runsWithLlm).toBe(2);
    expect(stats.fallbackRuns).toBe(1);
    expect(stats.fallbackEvents).toBe(1);
    expect(stats.fallbackRate).toBeCloseTo(0.5);
    expect(stats.fallbackModels).toEqual([{ label: "gpt-5.4-mini", events: 1 }]);
    expect(stats.reasons).toEqual([{ label: "rate_limit", events: 1 }]);
  });

  it("returns a null rate when no inspected run used an LLM", () => {
    const stats = deriveFallbackStats([detailedRun({ model_used: null })]);
    expect(stats.fallbackRate).toBeNull();
    expect(stats.fallbackEvents).toBe(0);
  });
});

describe("deriveRiskLiveStats", () => {
  it("computes means and comparison counts from valid predictions", () => {
    const stats = deriveRiskLiveStats([
      prediction({ id: "a", pytorch_score: 0.8, rule_baseline_score: 0.5, risk_class: 2 }),
      prediction({ id: "b", pytorch_score: 0.2, rule_baseline_score: 0.5, risk_class: 0 }),
      prediction({ id: "c", pytorch_score: 0.4, rule_baseline_score: 0.4, risk_class: 1 }),
      prediction({
        id: "d",
        pytorch_score: Number.NaN,
        rule_baseline_score: 0.5,
        model_version: "risk_mlp_v2",
      }),
    ]);
    expect(stats.count).toBe(3);
    expect(stats.meanPytorch).toBeCloseTo((0.8 + 0.2 + 0.4) / 3);
    expect(stats.meanBaseline).toBeCloseTo((0.5 + 0.5 + 0.4) / 3);
    expect(stats.pytorchHigher).toBe(1);
    expect(stats.baselineHigher).toBe(1);
    expect(stats.ties).toBe(1);
    expect(stats.watchOrSevere).toBe(2);
    expect(stats.modelVersions).toEqual(["risk_mlp_v1", "risk_mlp_v2"]);
  });

  it("handles an empty list", () => {
    const stats = deriveRiskLiveStats([]);
    expect(stats.count).toBe(0);
    expect(stats.meanPytorch).toBeNull();
    expect(stats.meanBaseline).toBeNull();
  });
});

describe("riskScatterPoints", () => {
  it("keeps the newest valid predictions up to the limit", () => {
    const points = riskScatterPoints(
      [
        prediction({ id: "old", created_at: "2026-12-29T10:00:00Z" }),
        prediction({ id: "new", created_at: "2026-12-30T10:00:00Z" }),
        prediction({ id: "bad", pytorch_score: Number.POSITIVE_INFINITY }),
      ],
      1,
    );
    expect(points).toHaveLength(1);
    expect(points[0].id).toBe("new");
    expect(points[0].baseline).toBe(0.5);
  });
});
