import { describe, expect, it } from "vitest";
import {
  STANDARD_THRESHOLDS,
  THRESHOLD_FIELDS,
  THRESHOLD_PRESETS,
  latestPredictionsBySite,
  predictionsForSite,
  riskClassBySite,
  riskClassLabel,
} from "./risk";
import type { RiskPrediction } from "./types";

function prediction(
  id: string,
  siteId: string | null,
  riskClass: 0 | 1 | 2,
  createdAt: string,
): RiskPrediction {
  return {
    id,
    site_id: siteId,
    model_version: "risk-mlp-0.1.0",
    pytorch_score: riskClass / 2,
    rule_baseline_score: 0.4,
    risk_class: riskClass,
    confidence: 0.8,
    top_contributing_features: [],
    created_at: createdAt,
  };
}

describe("latestPredictionsBySite", () => {
  const rows: RiskPrediction[] = [
    prediction("p1", "site-a", 0, "2026-12-30T08:00:00Z"),
    prediction("p2", "site-a", 2, "2026-12-30T11:00:00Z"),
    prediction("p3", "site-b", 1, "2026-12-30T09:00:00Z"),
    prediction("p4", null, 2, "2026-12-30T12:00:00Z"),
  ];

  it("keeps the newest prediction per site and ignores site-less rows", () => {
    const latest = latestPredictionsBySite(rows);
    expect([...latest.keys()].sort()).toEqual(["site-a", "site-b"]);
    expect(latest.get("site-a")?.id).toBe("p2");
    expect(latest.get("site-b")?.id).toBe("p3");
  });

  it("prefers later rows when timestamps tie", () => {
    const latest = latestPredictionsBySite([
      prediction("old", "site-a", 0, "2026-12-30T11:00:00Z"),
      prediction("new", "site-a", 1, "2026-12-30T11:00:00Z"),
    ]);
    expect(latest.get("site-a")?.id).toBe("new");
  });

  it("falls back to window_end when created_at is missing", () => {
    const stale = { ...prediction("stale", "site-a", 0, "2026-12-30T08:00:00Z"), created_at: undefined };
    const live = { ...prediction("live", "site-a", 1, "2026-01-01T00:00:00Z"), created_at: undefined, window_end: "2026-12-30T10:00:00Z" };
    const latest = latestPredictionsBySite([stale, live]);
    expect(latest.get("site-a")?.id).toBe("live");
  });

  it("exposes risk classes per site", () => {
    const classes = riskClassBySite(rows);
    expect(classes.get("site-a")).toBe(2);
    expect(classes.get("site-b")).toBe(1);
    expect(classes.has("site-missing")).toBe(false);
  });
});

describe("riskClassLabel", () => {
  it("names each class and falls back for unscored sites", () => {
    expect(riskClassLabel(0)).toBe("Nominal");
    expect(riskClassLabel(1)).toBe("Watch");
    expect(riskClassLabel(2)).toBe("Severe");
    expect(riskClassLabel(null)).toBe("Unscored");
    expect(riskClassLabel(undefined)).toBe("Unscored");
  });
});

describe("predictionsForSite", () => {
  it("filters one site and sorts newest first", () => {
    const rows = [
      prediction("a", "site-a", 0, "2026-12-30T08:00:00Z"),
      prediction("b", "site-b", 1, "2026-12-30T09:00:00Z"),
      prediction("c", "site-a", 2, "2026-12-30T11:00:00Z"),
    ];
    expect(predictionsForSite(rows, "site-a").map((r) => r.id)).toEqual(["c", "a"]);
    expect(predictionsForSite(rows, "nope")).toEqual([]);
  });
});

describe("threshold presets", () => {
  it("keeps the standard rubric aligned with the 12 seed threshold keys", () => {
    expect(THRESHOLD_FIELDS).toHaveLength(12);
    expect(Object.keys(STANDARD_THRESHOLDS).sort()).toEqual(
      THRESHOLD_FIELDS.map((f) => f.key).sort(),
    );
    expect(STANDARD_THRESHOLDS.wind_gust_watch_kmh).toBe(60);
    expect(STANDARD_THRESHOLDS.visibility_severe_m).toBe(500);
  });

  it("ships three presets with full threshold sets and no negative numbers", () => {
    expect(THRESHOLD_PRESETS).toHaveLength(3);
    for (const preset of THRESHOLD_PRESETS) {
      expect(Object.keys(preset.thresholds).sort()).toEqual(Object.keys(STANDARD_THRESHOLDS).sort());
      for (const value of Object.values(preset.thresholds)) expect(value).toBeGreaterThan(0);
    }
    const solar = THRESHOLD_PRESETS.find((p) => p.id === "heat_sensitive");
    expect(solar?.thresholds.heat_watch_c).toBeLessThan(STANDARD_THRESHOLDS.heat_watch_c);
  });
});
