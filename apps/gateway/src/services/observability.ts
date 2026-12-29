import { toNumber, type Db } from "../db.js";
import { HttpError } from "../errors.js";
import { getWorkspaceById } from "./accounts.js";
import { getBudgetStatus, type BudgetStatus } from "./budget.js";
import { DECISIONS, REASON_TAGS } from "./feedback.js";
import { RUN_STATUSES, type RunStatus } from "./runs.js";

export interface LatencyStats {
  count: number;
  p50_ms: number | null;
  p95_ms: number | null;
  avg_ms: number | null;
}

export interface ObservabilitySummary {
  workspace_id: string;
  generated_at: string;
  budget: BudgetStatus;
  runs: {
    total: number;
    by_status: Record<RunStatus, number>;
  };
  tokens: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    estimated_cost_usd: number;
  };
  latency: {
    ttft_ms: LatencyStats;
    total_ms: LatencyStats;
  };
  feedback: {
    total: number;
    exported_to_eval: number;
    pending_export: number;
    by_decision: Record<string, number>;
    by_reason_tag: Record<string, number>;
  };
  deliveries: {
    total: number;
    by_status: Record<string, number>;
  };
  mock_events: number;
}

const DELIVERY_STATUSES = ["pending", "delivered", "failed", "retrying"] as const;

/** Nearest-rank percentile over an ascending list. Returns null when empty. */
export function nearestRankPercentile(sortedValues: number[], percentile: number): number | null {
  if (sortedValues.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * sortedValues.length);
  const index = Math.min(sortedValues.length - 1, Math.max(0, rank - 1));
  return sortedValues[index] ?? null;
}

export function latencyStats(values: Array<number | null | undefined>): LatencyStats {
  const finite = values
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (finite.length === 0) {
    return { count: 0, p50_ms: null, p95_ms: null, avg_ms: null };
  }
  const sum = finite.reduce((total, value) => total + value, 0);
  return {
    count: finite.length,
    p50_ms: nearestRankPercentile(finite, 50),
    p95_ms: nearestRankPercentile(finite, 95),
    avg_ms: Math.round(sum / finite.length),
  };
}

function zeroRecord<K extends string>(keys: readonly K[]): Record<K, number> {
  const record = {} as Record<K, number>;
  for (const key of keys) record[key] = 0;
  return record;
}

export async function getObservabilitySummary(
  db: Db,
  workspaceId: string,
  now: Date = new Date(),
): Promise<ObservabilitySummary> {
  const workspace = await getWorkspaceById(db, workspaceId);
  if (!workspace) throw new HttpError(404, "workspace_not_found", "workspace not found");

  const [
    budget,
    runRows,
    tokenRow,
    latencyRows,
    feedbackTotals,
    feedbackDecisionRows,
    feedbackReasonRows,
    deliveryRows,
    mockRow,
  ] = await Promise.all([
    getBudgetStatus(db, workspace, now),
    db.all(
      "SELECT status, COUNT(*) AS total FROM agent_runs WHERE workspace_id = ? GROUP BY status",
      [workspaceId],
    ),
    db.get(
      `SELECT COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(estimated_cost_usd), 0) AS cost_usd
       FROM agent_runs WHERE workspace_id = ?`,
      [workspaceId],
    ),
    db.all(
      "SELECT ttft_ms, total_latency_ms FROM agent_runs WHERE workspace_id = ?",
      [workspaceId],
    ),
    db.get(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN f.exported_to_eval = ? THEN 1 ELSE 0 END), 0) AS exported
       FROM operator_feedback f
       JOIN agent_runs r ON r.id = f.agent_run_id
       WHERE r.workspace_id = ?`,
      [true, workspaceId],
    ),
    db.all(
      `SELECT f.decision, COUNT(*) AS total
       FROM operator_feedback f
       JOIN agent_runs r ON r.id = f.agent_run_id
       WHERE r.workspace_id = ?
       GROUP BY f.decision`,
      [workspaceId],
    ),
    db.all(
      `SELECT f.reason_tag, COUNT(*) AS total
       FROM operator_feedback f
       JOIN agent_runs r ON r.id = f.agent_run_id
       WHERE r.workspace_id = ?
       GROUP BY f.reason_tag`,
      [workspaceId],
    ),
    db.all(
      `SELECT d.status, COUNT(*) AS total
       FROM webhook_deliveries d
       JOIN agent_runs r ON r.id = d.agent_run_id
       WHERE r.workspace_id = ?
       GROUP BY d.status`,
      [workspaceId],
    ),
    db.get("SELECT COUNT(*) AS total FROM mock_receiver_events WHERE workspace_id = ?", [
      workspaceId,
    ]),
  ]);

  const byStatus = zeroRecord(RUN_STATUSES);
  for (const row of runRows) {
    const status = String(row.status);
    if (status in byStatus) byStatus[status as RunStatus] = toNumber(row.total);
  }
  const runsTotal = Object.values(byStatus).reduce((total, count) => total + count, 0);

  const byDecision: Record<string, number> = zeroRecord(DECISIONS);
  for (const row of feedbackDecisionRows) {
    const decision = String(row.decision);
    if (decision in byDecision) byDecision[decision] = toNumber(row.total);
  }
  const byReasonTag: Record<string, number> = zeroRecord(REASON_TAGS);
  for (const row of feedbackReasonRows) {
    const tag = String(row.reason_tag);
    if (tag in byReasonTag) byReasonTag[tag] = toNumber(row.total);
  }
  const feedbackTotal = toNumber(feedbackTotals?.total);
  const exported = toNumber(feedbackTotals?.exported);

  const byDeliveryStatus: Record<string, number> = zeroRecord(DELIVERY_STATUSES);
  for (const row of deliveryRows) {
    const status = String(row.status);
    if (status in byDeliveryStatus) byDeliveryStatus[status] = toNumber(row.total);
  }
  const deliveryTotal = Object.values(byDeliveryStatus).reduce((sum, count) => sum + count, 0);

  const promptTokens = toNumber(tokenRow?.prompt_tokens);
  const completionTokens = toNumber(tokenRow?.completion_tokens);

  return {
    workspace_id: workspaceId,
    generated_at: now.toISOString(),
    budget,
    runs: { total: runsTotal, by_status: byStatus },
    tokens: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      estimated_cost_usd: Number(toNumber(tokenRow?.cost_usd).toFixed(6)),
    },
    latency: {
      ttft_ms: latencyStats(latencyRows.map((row) => row.ttft_ms as number | null)),
      total_ms: latencyStats(latencyRows.map((row) => row.total_latency_ms as number | null)),
    },
    feedback: {
      total: feedbackTotal,
      exported_to_eval: exported,
      pending_export: Math.max(0, feedbackTotal - exported),
      by_decision: byDecision,
      by_reason_tag: byReasonTag,
    },
    deliveries: { total: deliveryTotal, by_status: byDeliveryStatus },
    mock_events: toNumber(mockRow?.total),
  };
}
