import type {
  AgentRun,
  AgentRunListItem,
  RiskClass,
  RiskPrediction,
} from "./types";

/** Pure derivations for the observability view; all inputs are live API rows. */

export interface ModelUsageRow {
  model: string;
  runs: number;
  tokens: number;
  costUsd: number;
  share: number;
}

/** Group recent runs by `model_used`. Runs without a recorded model are skipped. */
export function deriveModelUsage(runs: readonly AgentRunListItem[]): ModelUsageRow[] {
  const byModel = new Map<string, { runs: number; tokens: number; costUsd: number }>();
  for (const run of runs) {
    const model = run.model_used?.trim();
    if (!model) continue;
    const current = byModel.get(model) ?? { runs: 0, tokens: 0, costUsd: 0 };
    current.runs += 1;
    current.tokens +=
      (Number.isFinite(run.prompt_tokens) ? run.prompt_tokens : 0) +
      (Number.isFinite(run.completion_tokens) ? run.completion_tokens : 0);
    current.costUsd +=
      Number.isFinite(run.estimated_cost_usd) && run.estimated_cost_usd > 0
        ? run.estimated_cost_usd
        : 0;
    byModel.set(model, current);
  }
  const totalRuns = Array.from(byModel.values()).reduce((sum, entry) => sum + entry.runs, 0);
  return Array.from(byModel.entries())
    .map(([model, entry]) => ({
      model,
      runs: entry.runs,
      tokens: entry.tokens,
      costUsd: entry.costUsd,
      share: totalRuns > 0 ? entry.runs / totalRuns : 0,
    }))
    .sort((a, b) => b.runs - a.runs || b.tokens - a.tokens || a.model.localeCompare(b.model));
}

export interface FallbackCount {
  label: string;
  events: number;
}

export interface FallbackStats {
  /** Runs passed in for inspection (detail payloads, bounded by the caller). */
  inspectedRuns: number;
  /** Inspected runs that recorded an LLM call. */
  runsWithLlm: number;
  fallbackRuns: number;
  fallbackEvents: number;
  /** fallbackRuns / runsWithLlm, or null when no inspected run used an LLM. */
  fallbackRate: number | null;
  fallbackModels: FallbackCount[];
  reasons: FallbackCount[];
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function toCounts(counts: Map<string, number>): FallbackCount[] {
  return Array.from(counts.entries())
    .map(([label, events]) => ({ label, events }))
    .sort((a, b) => b.events - a.events || a.label.localeCompare(b.label));
}

/** Count `llm_fallback` trace events across detailed runs. */
export function deriveFallbackStats(runs: readonly AgentRun[]): FallbackStats {
  const modelCounts = new Map<string, number>();
  const reasonCounts = new Map<string, number>();
  let runsWithLlm = 0;
  let fallbackRuns = 0;
  let fallbackEvents = 0;

  for (const run of runs) {
    if (run.model_used?.trim()) runsWithLlm += 1;
    let runFallbacks = 0;
    for (const event of run.trace_events ?? []) {
      if (event.type !== "llm_fallback") continue;
      runFallbacks += 1;
      const toModel = typeof event.to_model === "string" ? event.to_model.trim() : "";
      if (toModel) bump(modelCounts, toModel);
      const reason = typeof event.reason === "string" ? event.reason.trim() : "";
      if (reason) bump(reasonCounts, reason);
    }
    if (runFallbacks > 0) {
      fallbackRuns += 1;
      fallbackEvents += runFallbacks;
    }
  }

  return {
    inspectedRuns: runs.length,
    runsWithLlm,
    fallbackRuns,
    fallbackEvents,
    fallbackRate: runsWithLlm > 0 ? fallbackRuns / runsWithLlm : null,
    fallbackModels: toCounts(modelCounts),
    reasons: toCounts(reasonCounts),
  };
}

export interface RiskLiveStats {
  count: number;
  meanPytorch: number | null;
  meanBaseline: number | null;
  pytorchHigher: number;
  baselineHigher: number;
  ties: number;
  watchOrSevere: number;
  modelVersions: string[];
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Summary of stored PyTorch vs rule-baseline scores from live predictions. */
export function deriveRiskLiveStats(predictions: readonly RiskPrediction[]): RiskLiveStats {
  const versions = new Set<string>();
  let pytorchSum = 0;
  let baselineSum = 0;
  let count = 0;
  let pytorchHigher = 0;
  let baselineHigher = 0;
  let ties = 0;
  let watchOrSevere = 0;

  for (const prediction of predictions) {
    if (prediction.model_version) versions.add(prediction.model_version);
    if (!finite(prediction.pytorch_score) || !finite(prediction.rule_baseline_score)) continue;
    count += 1;
    pytorchSum += prediction.pytorch_score;
    baselineSum += prediction.rule_baseline_score;
    const gap = prediction.pytorch_score - prediction.rule_baseline_score;
    if (gap > 1e-9) pytorchHigher += 1;
    else if (gap < -1e-9) baselineHigher += 1;
    else ties += 1;
    if (prediction.risk_class >= 1) watchOrSevere += 1;
  }

  return {
    count,
    meanPytorch: count > 0 ? pytorchSum / count : null,
    meanBaseline: count > 0 ? baselineSum / count : null,
    pytorchHigher,
    baselineHigher,
    ties,
    watchOrSevere,
    modelVersions: Array.from(versions).sort(),
  };
}

export interface RiskScatterPoint {
  id: string;
  baseline: number;
  pytorch: number;
  riskClass: RiskClass;
  siteId: string | null;
  createdAt: string | null;
  modelVersion: string;
}

function predictionTime(prediction: RiskPrediction): number {
  const raw = prediction.created_at ?? prediction.window_end ?? "";
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Latest valid predictions for the PyTorch-vs-baseline scatter, newest first. */
export function riskScatterPoints(
  predictions: readonly RiskPrediction[],
  limit = 80,
): RiskScatterPoint[] {
  const valid = predictions.filter(
    (prediction) =>
      finite(prediction.pytorch_score) && finite(prediction.rule_baseline_score),
  );
  const sorted = [...valid].sort((a, b) => predictionTime(b) - predictionTime(a));
  return sorted.slice(0, Math.max(0, limit)).map((prediction, index) => ({
    id: prediction.id ?? `${prediction.site_id ?? "site"}-${prediction.created_at ?? index}-${index}`,
    baseline: prediction.rule_baseline_score,
    pytorch: prediction.pytorch_score,
    riskClass: prediction.risk_class,
    siteId: prediction.site_id ?? null,
    createdAt: prediction.created_at ?? prediction.window_end ?? null,
    modelVersion: prediction.model_version,
  }));
}
