import { describe, expect, it } from "vitest";
import type { AgentInterruptPayload } from "./types";
import {
  createEndpointSchema,
  createRunSchema,
  createSiteSchema,
  decisionSchema,
  editablePlanFromInterrupt,
  editedPlanSchema,
  fieldErrors,
  issuesFrom,
  loginSchema,
  sopSearchSchema,
} from "./schemas";

const validEdit = {
  summary: "Delay berth ops for 6 hours.",
  severity: "high" as const,
  recommended_actions: [
    {
      action_type: "flag_route_delay" as const,
      reason: "Gusts exceed severe threshold.",
      parameters: { route: "INMUN-Mundra" },
    },
  ],
};

describe("decisionSchema", () => {
  it("accepts approve and reject without an edited payload", () => {
    expect(
      decisionSchema.safeParse({ decision: "approve", reason_tag: "good", notes: "Looks right." })
        .success,
    ).toBe(true);
    expect(
      decisionSchema.safeParse({ decision: "reject", reason_tag: "unsafe_action" }).success,
    ).toBe(true);
  });

  it("requires edited_payload for edit and rejects it for other decisions", () => {
    const missing = decisionSchema.safeParse({ decision: "edit", reason_tag: "good" });
    expect(missing.success).toBe(false);
    expect(fieldErrors(missing.error!)["edited_payload"]).toContain("required");

    const extra = decisionSchema.safeParse({
      decision: "approve",
      reason_tag: "good",
      edited_payload: validEdit,
    });
    expect(extra.success).toBe(false);
    expect(fieldErrors(extra.error!)["edited_payload"]).toContain("only allowed");

    expect(
      decisionSchema.safeParse({
        decision: "edit",
        reason_tag: "wrong_severity",
        edited_payload: validEdit,
      }).success,
    ).toBe(true);
  });

  it("rejects unknown keys and overlong notes", () => {
    expect(
      decisionSchema.safeParse({ decision: "approve", reason_tag: "good", extra: 1 }).success,
    ).toBe(false);
    expect(
      decisionSchema.safeParse({
        decision: "approve",
        reason_tag: "good",
        notes: "x".repeat(2001),
      }).success,
    ).toBe(false);
  });
});

describe("editedPlanSchema", () => {
  it("rejects an empty payload and an empty recommended_actions change", () => {
    const empty = editedPlanSchema.safeParse({});
    expect(empty.success).toBe(false);
    if (!empty.success) {
      expect(issuesFrom(empty.error).map((i) => i.message)).toContain(
        "edited_payload must change at least one field",
      );
    }
    expect(editedPlanSchema.safeParse({ recommended_actions: [] }).success).toBe(true);
  });

  it("enforces the side_effect mapping per action type", () => {
    const bad = editedPlanSchema.safeParse({
      recommended_actions: [
        {
          action_type: "recheck_forecast",
          reason: "Refresh the forecast.",
          side_effect: "mutating",
        },
      ],
    });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      const issues = issuesFrom(bad.error);
      expect(issues[0].path).toBe("recommended_actions.0.side_effect");
      expect(issues[0].message).toBe("recheck_forecast is a read action, not mutating");
    }
    const good = editedPlanSchema.safeParse({
      recommended_actions: [
        { action_type: "recheck_forecast", reason: "Refresh.", side_effect: "read" },
        { action_type: "flag_route_delay", reason: "Delay.", parameters: {}, side_effect: "mutating" },
      ],
    });
    expect(good.success).toBe(true);
  });

  it("caps actions at 8, validates confidence, and rejects extra keys", () => {
    const actions = Array.from({ length: 9 }, (_, i) => ({
      action_type: "create_incident_ticket" as const,
      reason: `Ticket ${i}`,
    }));
    expect(editedPlanSchema.safeParse({ recommended_actions: actions }).success).toBe(false);
    expect(editedPlanSchema.safeParse({ confidence: 1.2 }).success).toBe(false);
    expect(editedPlanSchema.safeParse({ confidence: 0.62 }).success).toBe(true);
    expect(editedPlanSchema.safeParse({ unknown: true }).success).toBe(false);
    expect(editedPlanSchema.safeParse({ summary: "   " }).success).toBe(false);
  });

  it("trims strings and defaults missing parameters to an empty object", () => {
    const parsed = editedPlanSchema.parse({
      summary: "  Hold departures.  ",
      recommended_actions: [{ action_type: "recheck_forecast", reason: "  Look again.  " }],
    });
    expect(parsed.summary).toBe("Hold departures.");
    expect(parsed.recommended_actions?.[0].reason).toBe("Look again.");
    expect(parsed.recommended_actions?.[0].parameters).toEqual({});
  });
});

describe("login and run schemas", () => {
  it("validates login emails and run requests", () => {
    expect(loginSchema.safeParse({ email: "ops@vayuops.local", password: "x" }).success).toBe(true);
    expect(loginSchema.safeParse({ email: "not-an-email", password: "x" }).success).toBe(false);
    expect(loginSchema.safeParse({ email: "ops@vayuops.local", password: "" }).success).toBe(false);

    expect(createRunSchema.safeParse({ site_id: "site-1" }).success).toBe(true);
    expect(createRunSchema.safeParse({ site_id: " " }).success).toBe(false);
    expect(createRunSchema.safeParse({ site_id: "site-1", query: "x".repeat(2001) }).success).toBe(
      false,
    );
  });
});

describe("site, endpoint, and SOP search schemas", () => {
  it("bounds site coordinates and threshold values", () => {
    const base = { name: "Porbandar Jetty", site_type: "port", lat: 21.64, lon: 69.6 };
    expect(createSiteSchema.safeParse(base).success).toBe(true);
    expect(createSiteSchema.safeParse({ ...base, lat: -90, lon: 180 }).success).toBe(true);
    expect(createSiteSchema.safeParse({ ...base, lat: 90.1 }).success).toBe(false);
    expect(createSiteSchema.safeParse({ ...base, lon: -180.5 }).success).toBe(false);
    expect(
      createSiteSchema.safeParse({ ...base, risk_thresholds: { wind_gust_watch_kmh: -1 } }).success,
    ).toBe(false);
    expect(
      createSiteSchema.safeParse({ ...base, webhook_url: "ftp://example.test/hook" }).success,
    ).toBe(false);
    expect(
      createSiteSchema.safeParse({ ...base, webhook_url: "https://ops.example.test/hook" }).success,
    ).toBe(true);
  });

  it("checks webhook secret length and line breaks", () => {
    const base = { name: "Ops ERP", url: "http://localhost:8080/api/mock-erp-webhook" };
    expect(createEndpointSchema.safeParse({ ...base, secret: "short" }).success).toBe(false);
    expect(
      createEndpointSchema.safeParse({ ...base, secret: "0123456789abcdef\n" }).success,
    ).toBe(false);
    expect(
      createEndpointSchema.safeParse({ ...base, secret: "0123456789abcdef" }).success,
    ).toBe(true);
    expect(createEndpointSchema.safeParse({ ...base, secret: "0123456789abcdef", url: "nope" }).success).toBe(
      false,
    );
  });

  it("applies SOP search defaults and limits", () => {
    const parsed = sopSearchSchema.parse({ query: "cyclone berth closure" });
    expect(parsed).toEqual({
      query: "cyclone berth closure",
      mode: "hybrid",
      limit: 8,
      use_reranker: false,
    });
    expect(sopSearchSchema.safeParse({ query: "x", limit: 21 }).success).toBe(false);
    expect(sopSearchSchema.safeParse({ query: " " }).success).toBe(false);
  });
});

describe("editablePlanFromInterrupt", () => {
  it("copies the draft into the editable subset", () => {
    const interrupt = {
      run_id: "r1",
      thread_id: "t1",
      workspace: "default",
      site_id: "s1",
      site_name: "Mundra Port",
      severity: "high",
      summary: "Hold berth operations.",
      confidence: 0.71,
      proposed_actions: [
        {
          action_index: 0,
          action_type: "flag_route_delay",
          side_effect: "mutating",
          reason: "Gusts 78 km/h.",
          parameters: { route: "INMUN" },
        },
      ],
      citations: [
        {
          chunk_id: "c1",
          document_id: "d1",
          document_title: "Cyclone SOP",
          excerpt: "Stop crane operations above 60 km/h.",
        },
      ],
      uncertainty_notes: ["Forecast peak may shift."],
      risk_comparison: { pytorch_score: 0.82, rule_baseline_score: 0.55, risk_class: 2 },
      insufficient_sop_evidence: false,
    } satisfies AgentInterruptPayload;
    expect(editablePlanFromInterrupt(interrupt)).toEqual({
      summary: "Hold berth operations.",
      severity: "high",
      confidence: 0.71,
      recommended_actions: [
        {
          action_type: "flag_route_delay",
          reason: "Gusts 78 km/h.",
          parameters: { route: "INMUN" },
        },
      ],
      citations: ["c1"],
      uncertainty_notes: ["Forecast peak may shift."],
    });
  });
});
