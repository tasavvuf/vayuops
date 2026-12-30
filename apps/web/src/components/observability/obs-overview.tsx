"use client";

import { Gauge, Timer } from "lucide-react";
import CountUp from "@/components/CountUp";
import { Badge } from "@/components/ui/badge";
import type { BudgetStatus, LatencyStats, ObservabilitySummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  formatMs,
  formatNumber,
  formatTokens,
  formatUsd,
} from "@/lib/format";

function costDecimals(value: number): number {
  if (value >= 1) return 2;
  return 4;
}

function Tile({
  label,
  children,
  sub,
}: {
  label: string;
  children: React.ReactNode;
  sub: string;
}) {
  return (
    <div className="min-w-0 bg-surface px-3 py-2.5">
      <dt className="label-caps">{label}</dt>
      <dd className="mt-1 font-mono-data text-[17px] leading-none text-ink tabular-nums">
        {children}
      </dd>
      <p className="mt-1.5 text-[10px] leading-snug text-ink-faint">{sub}</p>
    </div>
  );
}

/** Six live counters from the workspace observability summary. */
export function ObsKpiStrip({ summary }: { summary: ObservabilitySummary }) {
  const { budget, runs, tokens, latency, deliveries } = summary;
  const dailyCost = budget.daily_cost_usd;
  const monthlyCost = budget.monthly_cost_usd;

  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-hairline bg-hairline md:grid-cols-3 xl:grid-cols-6">
      <Tile
        label="Agent runs"
        sub={`${runs.by_status.awaiting_approval ?? 0} awaiting · ${runs.by_status.failed ?? 0} failed`}
      >
        <CountUp
          to={runs.total}
          from={0}
          duration={0.55}
          separator=","
          trigger="view"
          className="text-[17px] leading-none text-ink"
        />
      </Tile>
      <Tile
        label="Tokens"
        sub={`${formatTokens(tokens.prompt_tokens)} in · ${formatTokens(tokens.completion_tokens)} out`}
      >
        <CountUp
          to={tokens.total_tokens}
          from={0}
          duration={0.55}
          format="compact"
          trigger="view"
          className="text-[17px] leading-none text-ink"
        />
      </Tile>
      <Tile
        label="Est. spend"
        sub={`today ${formatUsd(dailyCost)} · month ${formatUsd(monthlyCost)}`}
      >
        <CountUp
          to={tokens.estimated_cost_usd}
          from={0}
          duration={0.55}
          decimals={costDecimals(tokens.estimated_cost_usd)}
          prefix="$"
          trigger="view"
          className="text-[17px] leading-none text-ink"
        />
      </Tile>
      <Tile
        label="TTFT p50"
        sub={`p95 ${formatMs(latency.ttft_ms.p95_ms)} · n=${latency.ttft_ms.count}`}
      >
        {latency.ttft_ms.p50_ms === null ? (
          <span className="text-ink-muted">—</span>
        ) : (
          <CountUp
            to={latency.ttft_ms.p50_ms}
            from={0}
            duration={0.55}
            decimals={0}
            suffix=" ms"
            trigger="view"
            className="text-[17px] leading-none text-ink"
          />
        )}
      </Tile>
      <Tile
        label="Run latency p50"
        sub={`p95 ${formatMs(latency.total_ms.p95_ms)} · n=${latency.total_ms.count}`}
      >
        {latency.total_ms.p50_ms === null ? (
          <span className="text-ink-muted">—</span>
        ) : (
          <CountUp
            to={latency.total_ms.p50_ms}
            from={0}
            duration={0.55}
            decimals={0}
            suffix=" ms"
            trigger="view"
            className="text-[17px] leading-none text-ink"
          />
        )}
      </Tile>
      <Tile
        label="Deliveries"
        sub={`${deliveries.by_status.delivered ?? 0} delivered · ${deliveries.by_status.failed ?? 0} failed`}
      >
        <CountUp
          to={deliveries.total}
          from={0}
          duration={0.55}
          separator=","
          trigger="view"
          className="text-[17px] leading-none text-ink"
        />
      </Tile>
    </dl>
  );
}

function ratio(used: number, budget: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(budget) || budget <= 0) return 0;
  return Math.max(0, used / budget);
}

function BudgetBar({
  label,
  used,
  limit,
  remaining,
}: {
  label: string;
  used: number;
  limit: number;
  remaining: number;
}) {
  const fraction = ratio(used, limit);
  const pct = Math.min(100, Math.round(fraction * 100));
  const tone = fraction >= 1 ? "critical" : fraction >= 0.8 ? "warning" : "nominal";
  const color =
    tone === "critical"
      ? "var(--critical)"
      : tone === "warning"
        ? "var(--warning)"
        : "var(--nominal)";

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-[12px] font-medium text-ink">{label}</span>
        <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
          {formatTokens(used)} / {formatTokens(limit)} tokens · {pct}%
        </span>
      </div>
      <div
        className="mt-1.5 h-2 overflow-hidden rounded-[1px] bg-surface-sunken"
        role="progressbar"
        aria-label={`${label} token budget`}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
        aria-valuetext={`${formatTokens(used)} of ${formatTokens(limit)} tokens used`}
      >
        <div
          className="h-full rounded-[1px] transition-[width] duration-300 ease-instrument"
          style={{ width: `${pct}%`, backgroundColor: color }}
        />
      </div>
      <p className="mt-1 text-[10px] text-ink-faint">
        {remaining > 0
          ? `${formatTokens(remaining)} tokens remaining`
          : `Over budget by ${formatTokens(Math.max(0, used - limit))} tokens`}
      </p>
    </div>
  );
}

/** Daily and monthly token budgets with the workspace's estimated costs. */
export function BudgetPanel({
  budget,
  totalEstimatedCost,
}: {
  budget: BudgetStatus;
  totalEstimatedCost: number;
}) {
  return (
    <section
      aria-label="Token budget and spend"
      className="rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Gauge className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Budget and spend</h2>
        <span className="ml-auto font-mono-data text-[10px] text-ink-faint tabular-nums">
          {budget.monthly_runs} runs this month
        </span>
      </header>
      <div className="space-y-4 p-3.5">
        <BudgetBar
          label="Monthly tokens"
          used={budget.monthly_tokens_used}
          limit={budget.monthly_token_budget}
          remaining={budget.monthly_remaining_tokens}
        />
        <BudgetBar
          label="Daily tokens"
          used={budget.daily_tokens_used}
          limit={budget.daily_token_budget}
          remaining={budget.daily_remaining_tokens}
        />
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[2px] border border-hairline bg-hairline sm:grid-cols-4">
          <div className="bg-surface-sunken px-2.5 py-2">
            <dt className="label-caps">Daily spend</dt>
            <dd className="mt-1 font-mono-data text-[12px] text-ink tabular-nums">
              {formatUsd(budget.daily_cost_usd)}
            </dd>
          </div>
          <div className="bg-surface-sunken px-2.5 py-2">
            <dt className="label-caps">Monthly spend</dt>
            <dd className="mt-1 font-mono-data text-[12px] text-ink tabular-nums">
              {formatUsd(budget.monthly_cost_usd)}
            </dd>
          </div>
          <div className="bg-surface-sunken px-2.5 py-2">
            <dt className="label-caps">Daily runs</dt>
            <dd className="mt-1 font-mono-data text-[12px] text-ink tabular-nums">
              {formatNumber(budget.daily_runs)}
            </dd>
          </div>
          <div className="bg-surface-sunken px-2.5 py-2">
            <dt className="label-caps">Recorded runs</dt>
            <dd className="mt-1 font-mono-data text-[12px] text-ink tabular-nums">
              {formatUsd(totalEstimatedCost)}
            </dd>
          </div>
        </dl>
        <p className="text-[11px] leading-relaxed text-ink-faint">
          The gateway enforces budgets in tokens and resets daily and monthly counters at UTC
          boundaries. Dollar figures are estimates from configured model prices, not invoices.
        </p>
      </div>
    </section>
  );
}

function LatencyColumn({
  title,
  stats,
  hint,
}: {
  title: string;
  stats: LatencyStats;
  hint: string;
}) {
  const rows: Array<[string, string]> = [
    ["p50", formatMs(stats.p50_ms)],
    ["p95", formatMs(stats.p95_ms)],
    ["avg", formatMs(stats.avg_ms)],
  ];
  return (
    <div className="rounded-[2px] border border-hairline bg-surface-sunken p-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[12px] font-semibold text-ink">{title}</h3>
        <Badge variant="secondary">n={stats.count}</Badge>
      </div>
      <dl className="mt-2 grid grid-cols-3 gap-2">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="label-caps">{label}</dt>
            <dd className="mt-0.5 font-mono-data text-[13px] text-ink tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-[10px] leading-relaxed text-ink-faint">{hint}</p>
    </div>
  );
}

/** TTFT and end-to-end run latency percentiles from the gateway summary. */
export function LatencyPanel({
  ttft,
  total,
}: {
  ttft: LatencyStats;
  total: LatencyStats;
}) {
  return (
    <section
      aria-label="Latency percentiles"
      className={cn("rounded-[4px] border border-hairline bg-surface")}
    >
      <header className="flex items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Timer className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Latency</h2>
        <span className="ml-auto font-mono-data text-[10px] text-ink-faint tabular-nums">
          nearest-rank percentiles
        </span>
      </header>
      <div className="grid gap-3 p-3.5 sm:grid-cols-2">
        <LatencyColumn
          title="Time to first token"
          stats={ttft}
          hint="First streamed model token, as recorded on the agent run."
        />
        <LatencyColumn
          title="Total run latency"
          stats={total}
          hint="Draft completion to interrupt or final payload, end to end."
        />
      </div>
    </section>
  );
}
