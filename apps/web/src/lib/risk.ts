import type { RiskClass, RiskPrediction, RiskThresholds } from "./types";

/** Risk lookups shared by the console, queue, and onboarding screens. */

export const RISK_CLASS_LABELS: Record<RiskClass, string> = {
  0: "Nominal",
  1: "Watch",
  2: "Severe",
};

export function riskClassLabel(riskClass: RiskClass | null | undefined): string {
  if (riskClass === null || riskClass === undefined) return "Unscored";
  return RISK_CLASS_LABELS[riskClass] ?? "Unscored";
}

function predictionTime(prediction: RiskPrediction): number {
  const value = prediction.created_at ?? prediction.window_end ?? "";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Most recent prediction per site. Predictions without a site_id are ignored. */
export function latestPredictionsBySite(
  predictions: readonly RiskPrediction[],
): Map<string, RiskPrediction> {
  const latest = new Map<string, RiskPrediction>();
  for (const prediction of predictions) {
    if (!prediction.site_id) continue;
    const current = latest.get(prediction.site_id);
    if (!current || predictionTime(prediction) >= predictionTime(current)) {
      latest.set(prediction.site_id, prediction);
    }
  }
  return latest;
}

export function riskClassBySite(
  predictions: readonly RiskPrediction[],
): Map<string, RiskClass | null> {
  const out = new Map<string, RiskClass | null>();
  for (const [siteId, prediction] of latestPredictionsBySite(predictions)) {
    out.set(siteId, prediction.risk_class);
  }
  return out;
}

/** Predictions for one site, newest first. */
export function predictionsForSite(
  predictions: readonly RiskPrediction[],
  siteId: string,
): RiskPrediction[] {
  return predictions
    .filter((prediction) => prediction.site_id === siteId)
    .sort((a, b) => predictionTime(b) - predictionTime(a));
}

export const THRESHOLD_FIELDS: Array<{
  key: keyof RiskThresholds;
  label: string;
  unit: string;
}> = [
  { key: "wind_gust_watch_kmh", label: "Gust watch", unit: "km/h" },
  { key: "wind_gust_severe_kmh", label: "Gust severe", unit: "km/h" },
  { key: "wind_watch_kmh", label: "Wind watch", unit: "km/h" },
  { key: "wind_severe_kmh", label: "Wind severe", unit: "km/h" },
  { key: "precip_3h_watch_mm", label: "Rain 3h watch", unit: "mm" },
  { key: "precip_3h_severe_mm", label: "Rain 3h severe", unit: "mm" },
  { key: "pressure_drop_6h_watch_hpa", label: "Pressure drop watch", unit: "hPa/6h" },
  { key: "pressure_drop_6h_severe_hpa", label: "Pressure drop severe", unit: "hPa/6h" },
  { key: "heat_watch_c", label: "Heat watch", unit: "°C" },
  { key: "heat_severe_c", label: "Heat severe", unit: "°C" },
  { key: "visibility_watch_m", label: "Visibility watch", unit: "m" },
  { key: "visibility_severe_m", label: "Visibility severe", unit: "m" },
];

/**
 * Seed rubric from `sample_data/seed_sites.json`. The PyTorch model and rule
 * baseline on the server both use this rubric for the six demo sites.
 */
export const STANDARD_THRESHOLDS: Required<RiskThresholds> = {
  wind_gust_watch_kmh: 60,
  wind_gust_severe_kmh: 90,
  wind_watch_kmh: 40,
  wind_severe_kmh: 60,
  precip_3h_watch_mm: 20,
  precip_3h_severe_mm: 45,
  pressure_drop_6h_watch_hpa: 6,
  pressure_drop_6h_severe_hpa: 12,
  heat_watch_c: 38,
  heat_severe_c: 42,
  visibility_watch_m: 2000,
  visibility_severe_m: 500,
};

export interface ThresholdPreset {
  id: string;
  label: string;
  description: string;
  thresholds: Required<RiskThresholds>;
}

export const THRESHOLD_PRESETS: ThresholdPreset[] = [
  {
    id: "standard",
    label: "Coastal port or yard",
    description: "Seed rubric: gusts, sustained wind, 3h rain, pressure drop, heat, visibility.",
    thresholds: { ...STANDARD_THRESHOLDS },
  },
  {
    id: "exposed_coast",
    label: "Exposed coast",
    description: "Lower wind limits for open berths and coastal cranes.",
    thresholds: {
      ...STANDARD_THRESHOLDS,
      wind_gust_watch_kmh: 50,
      wind_gust_severe_kmh: 80,
      wind_watch_kmh: 35,
      wind_severe_kmh: 50,
    },
  },
  {
    id: "heat_sensitive",
    label: "Solar or heat-sensitive",
    description: "Standard wind limits with tighter heat and visibility limits for panels and inverters.",
    thresholds: {
      ...STANDARD_THRESHOLDS,
      heat_watch_c: 36,
      heat_severe_c: 40,
      visibility_watch_m: 3000,
      visibility_severe_m: 1000,
    },
  },
];

export const SITE_TYPE_OPTIONS = [
  { value: "port", label: "Port" },
  { value: "container_yard", label: "Container yard" },
  { value: "container_terminal", label: "Container terminal" },
  { value: "energy_corridor", label: "Energy corridor" },
  { value: "solar_site", label: "Solar site" },
  { value: "other", label: "Other" },
] as const;
