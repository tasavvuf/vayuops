"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, isAbortError } from "@/lib/api";
import { formatDateTimeUtc } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import {
  deriveFallbackStats,
  deriveModelUsage,
  type FallbackStats,
} from "@/lib/observability";
import type {
  AgentRun,
  AgentRunListItem,
  ObservabilitySummary,
  RiskPrediction,
} from "@/lib/types";
import { BudgetPanel, LatencyPanel, ObsKpiStrip } from "./obs-overview";
import { FeedbackPanel } from "./obs-feedback";
import { ModelsPanel } from "./obs-models";
import { RiskPanel } from "./obs-risk";

const RUN_SAMPLE = 100;
const PREDICTION_SAMPLE = 200;
const DETAIL_RUNS = 8;

interface LoadedData {
  summary: ObservabilitySummary;
  runs: AgentRunListItem[];
  predictions: RiskPrediction[];
  fallback: FallbackStats;
}

function isRun(value: AgentRun | null): value is AgentRun {
  return value !== null;
}

function LoadingLayout() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading observability summary">
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-hairline bg-hairline md:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="space-y-2 bg-surface px-3 py-3">
            <Skeleton className="h-2.5 w-16" />
            <Skeleton className="h-5 w-20" />
            <Skeleton className="h-2 w-24" />
          </div>
        ))}
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <Skeleton className="h-[220px] w-full rounded-[4px]" />
        <Skeleton className="h-[220px] w-full rounded-[4px]" />
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <Skeleton className="h-[240px] w-full rounded-[4px]" />
        <Skeleton className="h-[240px] w-full rounded-[4px]" />
      </div>
    </div>
  );
}

/** Operations telemetry: budget, latency, models, feedback, risk, and evals. */
export function ObservabilityView() {
  const [data, setData] = useState<LoadedData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestRef.current;
    setLoading(true);
    try {
      const [summary, runList, predictions] = await Promise.all([
        gateway.getObservability(controller.signal),
        gateway.listRuns({ limit: RUN_SAMPLE }, controller.signal),
        gateway.listPredictions({ limit: PREDICTION_SAMPLE }, controller.signal),
      ]);

      const inspectable = runList.runs
        .filter((run) => Boolean(run.model_used?.trim()))
        .slice(0, DETAIL_RUNS);
      const detailed = await Promise.all(
        inspectable.map((run) => gateway.getRun(run.id, controller.signal).catch(() => null)),
      );
      if (requestId !== requestRef.current || controller.signal.aborted) return;

      setData({
        summary,
        runs: runList.runs,
        predictions,
        fallback: deriveFallbackStats(detailed.filter(isRun)),
      });
      setError(null);
    } catch (err) {
      if (requestId !== requestRef.current || isAbortError(err)) return;
      setError(errorMessage(err));
    } finally {
      if (requestId === requestRef.current) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void load();
    });
    return () => {
      cancelled = true;
      requestRef.current += 1;
      abortRef.current?.abort();
    };
  }, [load]);

  const modelUsage = useMemo(() => deriveModelUsage(data?.runs ?? []), [data]);

  return (
    <div className="scrollbar-thin h-full min-h-0 overflow-y-auto">
      <div className="w-full space-y-4 px-4 py-4 sm:px-5 lg:px-6">
        <header className="flex flex-wrap items-start gap-3">
          <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-[2px] border border-hairline bg-surface">
            <Activity className="size-4 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.01em] text-ink">
              Observability
            </h1>
            <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-ink-muted">
              Run volume, token budget, latency, model fallback, and operator feedback for this
              workspace, plus the latest scored reports. Everything except the eval report is read
              live from the gateway.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {data ? (
              <span className="hidden font-mono-data text-[10px] text-ink-faint tabular-nums sm:inline">
                generated {formatDateTimeUtc(data.summary.generated_at)}
              </span>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
            >
              <RefreshCw
                className={loading ? "size-3.5 animate-spin" : "size-3.5"}
                strokeWidth={1.5}
                aria-hidden="true"
              />
              {loading ? "Refreshing…" : "Refresh"}
            </Button>
          </div>
        </header>

        {!data && loading ? <LoadingLayout /> : null}

        {!data && !loading && error ? (
          <div
            role="alert"
            className="rounded-[4px] border border-hairline bg-surface px-4 py-6 text-center"
          >
            <p className="text-[13px] font-medium text-critical-ink">
              Could not load the observability summary
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">{error}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-3"
              onClick={() => void load()}
            >
              <RefreshCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              Try again
            </Button>
          </div>
        ) : null}

        {data ? (
          <>
            {error ? (
              <p
                role="alert"
                className="rounded-[2px] border border-warning/40 bg-surface px-3 py-2 text-[11px] leading-relaxed text-warning"
              >
                Refresh failed: {error}. Showing the last loaded values.
              </p>
            ) : null}

            <ObsKpiStrip summary={data.summary} />

            <div className="grid items-start gap-3 lg:grid-cols-2">
              <BudgetPanel
                budget={data.summary.budget}
                totalEstimatedCost={data.summary.tokens.estimated_cost_usd}
              />
              <LatencyPanel
                ttft={data.summary.latency.ttft_ms}
                total={data.summary.latency.total_ms}
              />
            </div>

            <div className="grid items-start gap-3 lg:grid-cols-2">
              <ModelsPanel
                usage={modelUsage}
                runSampleSize={data.runs.length}
                fallback={data.fallback}
                loading={loading}
              />
              <FeedbackPanel feedback={data.summary.feedback} />
            </div>

            <RiskPanel predictions={data.predictions} />
          </>
        ) : null}
      </div>
    </div>
  );
}
