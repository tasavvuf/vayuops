import { toNumber, type Db } from "../db.js";
import { HttpError } from "../errors.js";
import type { Workspace } from "./accounts.js";

export interface BudgetUsage {
  daily_tokens_used: number;
  monthly_tokens_used: number;
  daily_cost_usd: number;
  monthly_cost_usd: number;
  daily_runs: number;
  monthly_runs: number;
}

export interface BudgetStatus extends BudgetUsage {
  workspace_id: string;
  day_start: string;
  month_start: string;
  daily_token_budget: number;
  monthly_token_budget: number;
  daily_remaining_tokens: number;
  monthly_remaining_tokens: number;
}

export function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function startOfUtcMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

async function usageSince(db: Db, workspaceId: string, since: Date): Promise<{
  tokens: number;
  cost: number;
  runs: number;
}> {
  const row = await db.get(
    `SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
            COALESCE(SUM(estimated_cost_usd), 0) AS cost,
            COUNT(*) AS runs
     FROM agent_runs
     WHERE workspace_id = ? AND created_at >= ?`,
    [workspaceId, since.toISOString()],
  );
  return {
    tokens: toNumber(row?.tokens),
    cost: toNumber(row?.cost),
    runs: toNumber(row?.runs),
  };
}

export async function getBudgetStatus(
  db: Db,
  workspace: Workspace,
  now: Date = new Date(),
): Promise<BudgetStatus> {
  const dayStart = startOfUtcDay(now);
  const monthStart = startOfUtcMonth(now);
  const [daily, monthly] = await Promise.all([
    usageSince(db, workspace.id, dayStart),
    usageSince(db, workspace.id, monthStart),
  ]);
  return {
    workspace_id: workspace.id,
    day_start: dayStart.toISOString(),
    month_start: monthStart.toISOString(),
    daily_token_budget: workspace.daily_token_budget,
    monthly_token_budget: workspace.monthly_token_budget,
    daily_tokens_used: daily.tokens,
    monthly_tokens_used: monthly.tokens,
    daily_cost_usd: Number(daily.cost.toFixed(6)),
    monthly_cost_usd: Number(monthly.cost.toFixed(6)),
    daily_runs: daily.runs,
    monthly_runs: monthly.runs,
    daily_remaining_tokens: Math.max(0, workspace.daily_token_budget - daily.tokens),
    monthly_remaining_tokens: Math.max(0, workspace.monthly_token_budget - monthly.tokens),
  };
}

/**
 * Refuse the call when the workspace has already spent its daily or monthly
 * token allowance. Usage is summed from completed agent runs, so a run that is
 * in flight right now is not counted until its tokens are recorded.
 */
export async function assertWithinBudget(
  db: Db,
  workspace: Workspace,
  now: Date = new Date(),
): Promise<BudgetStatus> {
  const status = await getBudgetStatus(db, workspace, now);
  const dailyExhausted = status.daily_tokens_used >= workspace.daily_token_budget;
  const monthlyExhausted = status.monthly_tokens_used >= workspace.monthly_token_budget;
  if (dailyExhausted || monthlyExhausted) {
    throw new HttpError(429, "budget_exceeded", "workspace token budget is exhausted", {
      limit: dailyExhausted ? "daily" : "monthly",
      daily_tokens_used: status.daily_tokens_used,
      daily_token_budget: status.daily_token_budget,
      monthly_tokens_used: status.monthly_tokens_used,
      monthly_token_budget: status.monthly_token_budget,
    });
  }
  return status;
}
