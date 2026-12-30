"use client";

import { ArrowDownRight, ArrowUpRight, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatAge, formatNumber, formatPercent, formatScore } from "@/lib/format";
import { riskToneFromClass, riskToneTextVar } from "@/lib/hazard";
import { riskClassLabel } from "@/lib/risk";
import type { RiskPrediction, TopContributingFeature } from "@/lib/types";

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function featureName(feature: string): string {
  return feature.replace(/_/g, " ");
}

function ScoreBar({
  label,
  value,
  colorVar,
  hint,
}: {
  label: string;
  value: number;
  colorVar: string;
  hint: string;
}) {
  const clamped = clamp01(value);
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <span className="text-[12px] text-ink">{label}</span>
        <span className="font-mono-data text-[12px] text-ink tabular-nums">
          {formatScore(value, 3)}
        </span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-[1px] bg-surface-sunken"
        role="img"
        aria-label={`${label} score ${formatScore(value, 3)} of 1`}
      >
        <div
          className="h-full rounded-[1px]"
          style={{ width: `${clamped * 100}%`, backgroundColor: colorVar }}
        />
      </div>
      <p className="mt-1 text-[11px] text-ink-faint">{hint}</p>
    </div>
  );
}

function FeatureRows({ features }: { features: readonly TopContributingFeature[] }) {
  if (features.length === 0) {
    return (
      <p className="text-[12px] text-ink-muted">
        The model did not record contributing features for this prediction.
      </p>
    );
  }
  const maxAbs = Math.max(...features.map((item) => Math.abs(item.contribution)), 0.0001);
  return (
    <ul className="divide-y divide-hairline border-y border-hairline">
      {features.slice(0, 4).map((item) => {
        const positive = item.contribution >= 0;
        const width = Math.max(2, Math.round((Math.abs(item.contribution) / maxAbs) * 100));
        return (
          <li key={item.feature} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 py-1.5">
            <span className="truncate text-[12px] text-ink">{featureName(item.feature)}</span>
            <span
              className={`font-mono-data text-[12px] tabular-nums ${positive ? "text-warning" : "text-nominal"}`}
            >
              {positive ? "+" : ""}
              {formatNumber(item.contribution, 2)}
            </span>
            <div className="col-span-2 mt-1 flex items-center gap-2">
              <span
                className="h-1 rounded-[1px]"
                style={{
                  width: `${width}%`,
                  backgroundColor: positive ? "var(--warning)" : "var(--nominal)",
                  opacity: 0.7,
                }}
                aria-hidden="true"
              />
              <span className="font-mono-data text-[10px] text-ink-faint">
                value {formatNumber(item.value, 2)}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * PyTorch risk score against the rule baseline, plus the features that moved
 * the model score most. Presentational only; scoring is triggered by the parent.
 */
export function RiskComparison({
  prediction,
  loading = false,
  scoring = false,
  canScore = false,
  onScore,
  error = null,
  now,
}: {
  prediction: RiskPrediction | null;
  loading?: boolean;
  scoring?: boolean;
  canScore?: boolean;
  onScore?: () => void;
  error?: string | null;
  /** Current epoch ms, from a ticking clock; omit to fall back to render time. */
  now?: number;
}) {
  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label="Loading risk prediction">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-1.5 w-full" />
        <Skeleton className="h-1.5 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  if (!prediction) {
    return (
      <div className="rounded-[2px] border border-dashed border-hairline px-3 py-4">
        <p className="text-[12px] text-ink-muted">
          No risk prediction has been stored for this site yet.
        </p>
        {onScore ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={onScore}
              disabled={!canScore || scoring}
            >
              <RefreshCw
                className={scoring ? "size-3.5 animate-spin" : "size-3.5"}
                strokeWidth={1.5}
                aria-hidden="true"
              />
              {scoring ? "Scoring…" : "Score risk now"}
            </Button>
            {!canScore ? (
              <span className="text-[11px] text-ink-muted">
                Operator role required to score.
              </span>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="mt-2 text-[12px] text-critical-ink">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const tone = riskToneFromClass(prediction.risk_class);
  const modelColor = riskToneTextVar(tone);
  const diff = prediction.pytorch_score - prediction.rule_baseline_score;
  const deltaLabel =
    Math.abs(diff) < 0.005
      ? "Model and baseline agree"
      : `Model ${diff > 0 ? "above" : "below"} baseline by ${formatScore(Math.abs(diff), 3)}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant={
            tone === "nominal" ? "nominal" : tone === "watch" ? "warning" : tone === "severe" ? "critical" : "secondary"
          }
        >
          {riskClassLabel(prediction.risk_class)} · class {prediction.risk_class}
        </Badge>
        {prediction.confidence !== null && prediction.confidence !== undefined ? (
          <span className="font-mono-data text-[11px] text-ink-muted">
            confidence {formatPercent(prediction.confidence)}
          </span>
        ) : null}
        {prediction.created_at ? (
          <span className="font-mono-data text-[11px] text-ink-faint">
            {formatAge(prediction.created_at, now)}
          </span>
        ) : null}
        {onScore ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={onScore}
            disabled={!canScore || scoring}
            className="ml-auto text-ink-muted"
            title={canScore ? "Re-run the PyTorch scorer for this site" : "Operator role required"}
          >
            <RefreshCw
              className={scoring ? "size-3 animate-spin" : "size-3"}
              strokeWidth={1.5}
              aria-hidden="true"
            />
            {scoring ? "Scoring…" : "Re-score"}
          </Button>
        ) : null}
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
        <ScoreBar
          label="PyTorch MLP"
          value={prediction.pytorch_score}
          colorVar={modelColor}
          hint={prediction.model_version}
        />
        <ScoreBar
          label="Rule baseline"
          value={prediction.rule_baseline_score}
          colorVar="var(--ink-faint)"
          hint="Deterministic rubric from the site thresholds"
        />
      </div>

      <p className="flex items-center gap-1.5 text-[12px] text-ink-muted">
        {diff > 0.005 ? (
          <ArrowUpRight className="size-3.5 text-warning" strokeWidth={1.5} aria-hidden="true" />
        ) : diff < -0.005 ? (
          <ArrowDownRight
            className="size-3.5 text-nominal"
            strokeWidth={1.5}
            aria-hidden="true"
          />
        ) : null}
        {deltaLabel}
      </p>

      <div>
        <h3 className="label-caps mb-1.5">Top contributions</h3>
        <FeatureRows features={prediction.top_contributing_features ?? []} />
        {prediction.features ? (
          <p className="mt-2 text-[11px] text-ink-faint">
            {Object.keys(prediction.features).length} input features recorded with this
            prediction.
          </p>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="text-[12px] text-critical-ink">
          {error}
        </p>
      ) : null}
    </div>
  );
}
