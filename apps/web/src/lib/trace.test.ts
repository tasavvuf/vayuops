import { describe, expect, it } from "vitest";
import { describeTrace, describeTraceEvent, traceToJson } from "./trace";
import type { AgentTraceEvent } from "./types";

function event(seq: number, type: string, extra: Record<string, unknown> = {}): AgentTraceEvent {
  return {
    seq,
    type,
    run_id: "run-1",
    thread_id: "thread-1",
    timestamp: "2026-12-30T10:00:00Z",
    ...extra,
  };
}

describe("describeTraceEvent", () => {
  it("labels node events and pulls summary numbers for some nodes", () => {
    const start = describeTraceEvent(event(1, "node_start", { node: "gather_context" }));
    expect(start.title).toBe("Gather context");
    expect(start.summary).toBe("Started");

    const done = describeTraceEvent(
      event(2, "node_end", {
        node: "gather_context",
        latency_ms: 120,
        site_name: "Mundra Port",
        snapshot_count: 24,
        hazard_count: 3,
      }),
    );
    expect(done.title).toBe("Gather context done");
    expect(done.summary).toContain("120 ms");
    expect(done.summary).toContain("24 snapshots");
    expect(done.summary).toContain("3 hazards");
    expect(done.details).toEqual(
      expect.arrayContaining([
        { label: "Site", value: "Mundra Port" },
        { label: "Snapshots", value: "24" },
      ]),
    );
  });

  it("summarizes retrieval and flags insufficient evidence", () => {
    const view = describeTraceEvent(
      event(4, "retrieval", {
        query: "cyclone crane storm",
        candidate_count: 0,
        best_dense_score: 0.21,
        abstention_threshold: 0.35,
        insufficient_sop_evidence: true,
        abstention_reason: "best_dense_score_below_threshold",
        latency_ms: 84,
      }),
    );
    expect(view.title).toBe("SOP retrieval");
    expect(view.tone).toBe("warning");
    expect(view.summary).toContain("below evidence threshold");
    expect(view.details).toEqual(
      expect.arrayContaining([
        { label: "Query", value: "cyclone crane storm" },
        { label: "Abstention reason", value: "best_dense_score_below_threshold" },
      ]),
    );
  });

  it("keeps llm token and fallback info without inventing missing values", () => {
    const view = describeTraceEvent(
      event(5, "llm_call", {
        purpose: "draft_action_plan",
        model_used: "gemini-flash",
        prompt_tokens: 1200,
        completion_tokens: 340,
        estimated_cost_usd: 0.0012,
        ttft_ms: 420,
        total_latency_ms: 2300,
        fallback_used: false,
      }),
    );
    expect(view.title).toBe("Draft action plan (LLM)");
    expect(view.summary).toContain("gemini-flash");
    expect(view.summary).toContain("2.30 s");
    expect(view.details).toEqual(
      expect.arrayContaining([
        { label: "Prompt tokens", value: "1200" },
        { label: "Estimated cost", value: "$0.0012" },
      ]),
    );

    const sparse = describeTraceEvent(event(6, "llm_call"));
    expect(sparse.summary).toBe("Model call");
    expect(sparse.details.some((row) => row.label === "Model")).toBe(false);
  });

  it("maps guard, approval, final, and error events to the right tones", () => {
    const guard = describeTraceEvent(
      event(7, "action_guard", { withheld_count: 2, insufficient_sop_evidence: true }),
    );
    expect(guard.tone).toBe("warning");
    expect(guard.summary).toContain("2 mutating withheld");

    const rejected = describeTraceEvent(
      event(8, "approval", { decision: "reject", reason_tag: "unsafe_action", notes: "no" }),
    );
    expect(rejected.tone).toBe("critical");
    expect(rejected.summary).toBe("Reject · Unsafe action");

    const final = describeTraceEvent(
      event(9, "final", {
        disposition: "approved",
        approved_action_count: 1,
        final_payload: {
          model_used: "gemini-flash",
          estimated_cost_usd: 0.001,
          total_latency_ms: 3000,
        },
      }),
    );
    expect(final.tone).toBe("nominal");
    expect(final.summary).toContain("Approved");
    expect(final.summary).toContain("gemini-flash");

    const error = describeTraceEvent(event(10, "error", { message: "provider down" }));
    expect(error.tone).toBe("critical");
    expect(error.summary).toBe("provider down");
  });

  it("falls back to a humanized type for unknown events", () => {
    const view = describeTraceEvent(event(11, "some_new_event"));
    expect(view.title).toBe("Some new event");
    expect(view.summary).toBeNull();
    expect(view.typeLabel).toBe("Some new event");
  });
});

describe("describeTrace", () => {
  it("sorts by seq and does not mutate the input", () => {
    const input = [
      event(3, "node_end", { node: "retrieve_sops" }),
      event(1, "node_start", { node: "retrieve_sops" }),
    ];
    const views = describeTrace(input);
    expect(views.map((view) => view.seq)).toEqual([1, 3]);
    expect(input.map((item) => item.seq)).toEqual([3, 1]);
  });
});

describe("traceToJson", () => {
  it("returns an empty array for no events and strips the duplicated final payload", () => {
    expect(traceToJson([])).toEqual({ text: "[]", omitted: false });
    const final = event(2, "final", {
      disposition: "approved",
      final_payload: { approved_actions: [1, 2, 3], notes: "big" },
    });
    const result = traceToJson([event(1, "node_start", { node: "gather_context" }), final]);
    expect(result.omitted).toBe(false);
    const parsed = JSON.parse(result.text) as Array<Record<string, unknown>>;
    expect(parsed[0]).toMatchObject({ type: "node_start", node: "gather_context" });
    expect(parsed[1]).toMatchObject({ final_payload: "(omitted here; shown in the run summary)" });
    expect(parsed).toHaveLength(2);
  });

  it("caps output to the latest events and reports the cut", () => {
    const events = Array.from({ length: 40 }, (_, index) =>
      event(index + 1, "tool_call", {
        tool: "get_weather_forecast",
        output_summary: "x".repeat(40),
      }),
    );
    const result = traceToJson(events, 600);
    expect(result.omitted).toBe(true);
    const parsed = JSON.parse(result.text) as AgentTraceEvent[];
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThan(40);
    expect(parsed.at(-1)?.seq).toBe(40);
    expect(JSON.stringify(parsed, null, 2).length).toBeLessThanOrEqual(700);
  });
});
