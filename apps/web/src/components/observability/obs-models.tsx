"use client";

import { Cpu, RefreshCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { formatNumber, formatPercent, formatUsd } from "@/lib/format";
import type { FallbackStats, ModelUsageRow } from "@/lib/observability";

function UsageTable({
  rows,
  loading,
  sampleSize,
}: {
  rows: readonly ModelUsageRow[];
  loading: boolean;
  sampleSize: number;
}) {
  if (loading) {
    return (
      <div className="space-y-2 p-3.5" aria-busy="true" aria-label="Loading model usage">
        {Array.from({ length: 2 }, (_, index) => (
          <Skeleton key={index} className="h-5 w-full" />
        ))}
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <p className="px-3.5 py-4 text-[12px] leading-relaxed text-ink-muted">
        No run has recorded a model yet. Run triage from the dispatch map and model usage will
        appear here.
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[420px] border-collapse text-left">
        <thead>
          <tr className="border-b border-hairline text-[10px] tracking-[0.06em] text-ink-faint uppercase">
            <th scope="col" className="px-3.5 py-2 font-medium">
              Model
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Runs
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Share
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Tokens
            </th>
            <th scope="col" className="px-3.5 py-2 text-right font-medium">
              Est. cost
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.model} className="border-b border-hairline last:border-b-0">
              <td className="px-3.5 py-2">
                <span className="font-mono-data text-[11px] break-all text-ink">{row.model}</span>
              </td>
              <td className="px-3 py-2 text-right font-mono-data text-[11px] text-ink tabular-nums">
                {formatNumber(row.runs)}
              </td>
              <td className="px-3 py-2 text-right font-mono-data text-[11px] text-ink-muted tabular-nums">
                {formatPercent(row.share, 1)}
              </td>
              <td className="px-3 py-2 text-right font-mono-data text-[11px] text-ink-muted tabular-nums">
                {formatNumber(row.tokens)}
              </td>
              <td className="px-3.5 py-2 text-right font-mono-data text-[11px] text-ink-muted tabular-nums">
                {formatUsd(row.costUsd)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t border-hairline px-3.5 py-2 text-[10px] text-ink-faint">
        Grouped from the latest {formatNumber(sampleSize)}{" "}
        {sampleSize === 1 ? "run" : "runs"} returned by the gateway. Runs without a recorded model
        are skipped.
      </p>
    </div>
  );
}

function FallbackDetail({
  fallback,
  loading,
}: {
  fallback: FallbackStats | null;
  loading: boolean;
}) {
  if (loading || !fallback) {
    return (
      <div className="space-y-2 p-3.5" aria-busy="true" aria-label="Loading fallback stats">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    );
  }

  const {
    runsWithLlm,
    fallbackRuns,
    fallbackEvents,
    fallbackRate,
    inspectedRuns,
    fallbackModels,
    reasons,
  } = fallback;
  const rateTone = fallbackRate === null ? "neutral" : fallbackRate === 0 ? "nominal" : "warning";

  return (
    <div className="space-y-3 p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label-caps">Fallback observed</span>
        {rateTone === "nominal" ? (
          <Badge variant="nominal">none seen</Badge>
        ) : rateTone === "warning" ? (
          <Badge variant="warning">fallback used</Badge>
        ) : (
          <Badge variant="secondary">no LLM runs yet</Badge>
        )}
        <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
          {fallbackRate === null ? "—" : formatPercent(fallbackRate, 0)} of LLM runs
        </span>
      </div>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[2px] border border-hairline bg-hairline sm:grid-cols-4">
        <div className="bg-surface-sunken px-2.5 py-2">
          <dt className="label-caps">Inspected</dt>
          <dd className="mt-0.5 font-mono-data text-[12px] text-ink tabular-nums">
            {formatNumber(inspectedRuns)}
          </dd>
        </div>
        <div className="bg-surface-sunken px-2.5 py-2">
          <dt className="label-caps">Used an LLM</dt>
          <dd className="mt-0.5 font-mono-data text-[12px] text-ink tabular-nums">
            {formatNumber(runsWithLlm)}
          </dd>
        </div>
        <div className="bg-surface-sunken px-2.5 py-2">
          <dt className="label-caps">Runs with fallback</dt>
          <dd className="mt-0.5 font-mono-data text-[12px] text-ink tabular-nums">
            {formatNumber(fallbackRuns)}
          </dd>
        </div>
        <div className="bg-surface-sunken px-2.5 py-2">
          <dt className="label-caps">Fallback events</dt>
          <dd className="mt-0.5 font-mono-data text-[12px] text-ink tabular-nums">
            {formatNumber(fallbackEvents)}
          </dd>
        </div>
      </dl>

      {fallbackModels.length > 0 || reasons.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {fallbackModels.length > 0 ? (
            <div>
              <h3 className="label-caps mb-1.5">Fallback models</h3>
              <ul className="space-y-1">
                {fallbackModels.map((item) => (
                  <li
                    key={item.label}
                    className="flex items-baseline justify-between gap-3 font-mono-data text-[11px]"
                  >
                    <span className="break-all text-ink">{item.label}</span>
                    <span className="text-ink-muted tabular-nums">{item.events}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {reasons.length > 0 ? (
            <div>
              <h3 className="label-caps mb-1.5">Reasons</h3>
              <ul className="space-y-1">
                {reasons.map((item) => (
                  <li
                    key={item.label}
                    className="flex items-baseline justify-between gap-3 font-mono-data text-[11px]"
                  >
                    <span className="break-all text-ink-muted">{item.label}</span>
                    <span className="text-ink-muted tabular-nums">{item.events}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      <p className="text-[10px] leading-relaxed text-ink-faint">
        Derived from <span className="font-mono-data">llm_fallback</span> trace events in the last{" "}
        {formatNumber(inspectedRuns)} recent {inspectedRuns === 1 ? "run" : "runs"} fetched in
        detail. Runs whose trace was not inspected are not counted.
      </p>
    </div>
  );
}

/** Model mix and fallback events from recent runs. */
export function ModelsPanel({
  usage,
  runSampleSize,
  fallback,
  loading,
}: {
  usage: readonly ModelUsageRow[];
  runSampleSize: number;
  fallback: FallbackStats | null;
  loading: boolean;
}) {
  return (
    <section
      aria-label="Models and fallback"
      className="rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Cpu className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Models and fallback</h2>
        <span className="ml-auto inline-flex items-center gap-1 font-mono-data text-[10px] text-ink-faint">
          <RefreshCcw className="size-3" strokeWidth={1.5} aria-hidden="true" />
          live runs
        </span>
      </header>
      <UsageTable rows={usage} loading={loading} sampleSize={runSampleSize} />
      <div className="border-t border-hairline">
        <FallbackDetail fallback={fallback} loading={loading} />
      </div>
      <p className="border-t border-hairline px-3.5 py-2 text-[10px] leading-relaxed text-ink-faint">
        Fallback order: the primary model from env, then the optional OpenAI fallback.
      </p>
    </section>
  );
}
