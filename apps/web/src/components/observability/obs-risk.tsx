"use client";

import { FlaskConical, Layers } from "lucide-react";
import {
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import {
  AGENT_EVALS_STATUS,
  RISK_EVAL_REPORT,
  type RiskEvalRow,
} from "@/lib/eval-report";
import { formatNumber, formatScore } from "@/lib/format";
import { riskClassLabel } from "@/lib/risk";
import {
  deriveRiskLiveStats,
  riskScatterPoints,
  type RiskScatterPoint,
} from "@/lib/observability";
import type { RiskClass, RiskPrediction } from "@/lib/types";

const TICK = {
  fill: "var(--ink-muted)",
  fontSize: 10,
  fontFamily: "var(--font-jetbrains-mono)",
};

const CLASS_COLOR: Record<RiskClass, string> = {
  0: "var(--nominal)",
  1: "var(--warning)",
  2: "var(--critical)",
};

const CLASS_LABELS: Record<RiskClass, string> = {
  0: "Nominal",
  1: "Watch",
  2: "Severe",
};

function ScatterTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: RiskScatterPoint }>;
}) {
  const point = active ? payload?.[0]?.payload : undefined;
  if (!point) return null;
  return (
    <div className="rounded-[2px] border border-hairline-strong bg-surface px-2.5 py-2 text-[11px] shadow-[0_4px_12px_rgba(0,0,0,0.35)]">
      <p className="text-ink">{riskClassLabel(point.riskClass)}</p>
      <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 font-mono-data tabular-nums">
        <dt className="text-ink-muted">PyTorch</dt>
        <dd className="text-right text-ink">{formatScore(point.pytorch, 3)}</dd>
        <dt className="text-ink-muted">Baseline</dt>
        <dd className="text-right text-ink">{formatScore(point.baseline, 3)}</dd>
        <dt className="text-ink-muted">Model</dt>
        <dd className="text-right text-ink-muted">{point.modelVersion}</dd>
      </dl>
      <p className="mt-1 font-mono-data text-[10px] text-ink-faint">
        {point.createdAt ?? "no timestamp"}
      </p>
    </div>
  );
}

function Stat({
  label,
  value,
  tone = "text-ink",
}: {
  label: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="bg-surface-sunken px-2.5 py-2">
      <dt className="label-caps">{label}</dt>
      <dd className={`mt-1 font-mono-data text-[12px] leading-none tabular-nums ${tone}`}>
        {value}
      </dd>
    </div>
  );
}

function LiveRiskPanel({ predictions }: { predictions: readonly RiskPrediction[] }) {
  const stats = deriveRiskLiveStats(predictions);
  const points = riskScatterPoints(predictions, 80);

  return (
    <section
      aria-label="PyTorch risk score versus rule baseline"
      className="rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Layers className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">PyTorch vs rule baseline</h2>
        <Badge variant="secondary" className="ml-auto">
          live predictions
        </Badge>
      </header>

      <div className="space-y-3 p-3.5">
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[2px] border border-hairline bg-hairline sm:grid-cols-5">
          <Stat label="Scored windows" value={formatNumber(stats.count)} />
          <Stat label="Mean PyTorch" value={formatScore(stats.meanPytorch, 3)} />
          <Stat label="Mean baseline" value={formatScore(stats.meanBaseline, 3)} />
          <Stat
            label="PyTorch higher"
            value={`${formatNumber(stats.pytorchHigher)} / ${formatNumber(stats.baselineHigher)}`}
            tone="text-ink"
          />
          <Stat
            label="Watch or severe"
            value={formatNumber(stats.watchOrSevere)}
            tone="text-warning"
          />
        </dl>

        {points.length === 0 ? (
          <div className="rounded-[2px] border border-dashed border-hairline px-3 py-8 text-center">
            <p className="text-[12px] font-medium text-ink">No stored predictions yet</p>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
              Run risk triage from the dispatch map or call the predict endpoint to populate this
              comparison.
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-muted">
              {([0, 1, 2] as const).map((riskClass) => (
                <span key={riskClass} className="flex items-center gap-1.5">
                  <span
                    className="size-2 rounded-[1px]"
                    style={{ backgroundColor: CLASS_COLOR[riskClass] }}
                    aria-hidden="true"
                  />
                  {CLASS_LABELS[riskClass]}
                </span>
              ))}
              <span className="ml-auto font-mono-data text-[10px] text-ink-faint tabular-nums">
                latest {points.length} of {stats.count} · dashed line = equal scores
              </span>
            </div>
            <div
              className="h-[260px] w-full"
              role="img"
              aria-label={`Scatter plot of ${points.length} predictions. X axis is the rule baseline score, Y axis is the PyTorch score. ${stats.pytorchHigher} points above the equal line, ${stats.baselineHigher} below, ${stats.ties} tied.`}
            >
              <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ top: 8, right: 12, bottom: 6, left: -14 }}>
                  <CartesianGrid stroke="var(--hairline)" />
                  <XAxis
                    type="number"
                    dataKey="baseline"
                    name="Rule baseline"
                    domain={[0, 1]}
                    ticks={[0, 0.25, 0.5, 0.75, 1]}
                    tick={TICK}
                    tickLine={false}
                    axisLine={{ stroke: "var(--hairline)" }}
                    tickFormatter={(value: number) => formatScore(value, 2)}
                  />
                  <YAxis
                    type="number"
                    dataKey="pytorch"
                    name="PyTorch"
                    domain={[0, 1]}
                    ticks={[0, 0.25, 0.5, 0.75, 1]}
                    width={40}
                    tick={TICK}
                    tickLine={false}
                    axisLine={{ stroke: "var(--hairline)" }}
                    tickFormatter={(value: number) => formatScore(value, 2)}
                  />
                  <ReferenceLine
                    segment={[
                      { x: 0, y: 0 },
                      { x: 1, y: 1 },
                    ]}
                    stroke="var(--hairline-strong)"
                    strokeDasharray="4 4"
                    strokeWidth={1}
                  />
                  <Tooltip
                    content={<ScatterTooltip />}
                    cursor={{ strokeDasharray: "3 3", stroke: "var(--hairline-strong)" }}
                  />
                  <Scatter data={points} isAnimationActive={false}>
                    {points.map((point) => (
                      <Cell
                        key={point.id}
                        fill={CLASS_COLOR[point.riskClass]}
                        fillOpacity={0.9}
                      />
                    ))}
                  </Scatter>
                </ScatterChart>
              </ResponsiveContainer>
            </div>
            <p className="font-mono-data text-[10px] text-ink-faint">
              x: rule baseline score · y: PyTorch score · newer points win the 80-point cap
            </p>
          </>
        )}

        {stats.modelVersions.length > 0 ? (
          <p className="font-mono-data text-[10px] text-ink-faint">
            model versions: {stats.modelVersions.join(", ")}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function ReportRow({ row }: { row: RiskEvalRow }) {
  return (
    <tr className="border-b border-hairline last:border-b-0">
      <th scope="row" className="px-3.5 py-2.5 text-left align-top font-normal">
        <span className="block text-[12px] leading-snug font-medium text-ink">{row.model}</span>
        <span className="mt-0.5 block text-[10px] leading-snug text-ink-faint">{row.note}</span>
      </th>
      <td className="px-3 py-2.5 text-right align-top font-mono-data text-[11px] text-ink tabular-nums">
        {row.accuracy.toFixed(4)}
      </td>
      <td className="px-3 py-2.5 text-right align-top font-mono-data text-[11px] text-ink tabular-nums">
        {row.macroF1.toFixed(4)}
      </td>
      <td className="px-3.5 py-2.5 text-right align-top font-mono-data text-[11px] text-ink tabular-nums">
        {row.rocAucWatch.toFixed(4)}
      </td>
    </tr>
  );
}

/** Shipped evaluation evidence: the committed risk report and eval status. */
export function EvalReportPanel() {
  return (
    <section
      aria-label="Latest evaluation report"
      className="rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <FlaskConical className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Latest evaluation report</h2>
        <Badge variant="secondary" className="ml-auto">
          static report · {RISK_EVAL_REPORT.generatedAt}
        </Badge>
      </header>

      <div className="border-b border-hairline px-3.5 py-3">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h3 className="text-[12px] font-semibold text-ink">{RISK_EVAL_REPORT.title}</h3>
          <span className="font-mono-data text-[10px] text-ink-faint">
            {RISK_EVAL_REPORT.modelVersion} · test split n={formatNumber(RISK_EVAL_REPORT.testWindows)}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
          {RISK_EVAL_REPORT.split}
        </p>
        <div className="scrollbar-thin mt-2.5 overflow-x-auto rounded-[2px] border border-hairline">
          <table className="w-full min-w-[540px] border-collapse text-left">
            <thead>
              <tr className="border-b border-hairline bg-surface-sunken text-[10px] tracking-[0.06em] text-ink-faint uppercase">
                <th scope="col" className="px-3.5 py-2 font-medium">
                  Model
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Accuracy
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Macro F1
                </th>
                <th scope="col" className="px-3.5 py-2 text-right font-medium">
                  ROC-AUC ≥ watch
                </th>
              </tr>
            </thead>
            <tbody>
              {RISK_EVAL_REPORT.rows.map((row) => (
                <ReportRow key={row.model} row={row} />
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-ink-faint">
          Copied from <span className="font-mono-data">{RISK_EVAL_REPORT.sourcePath}</span>. Labels
          are threshold rules applied to historical Open-Meteo forecast archive rows, not incident
          logs. This is a static report, not live telemetry.
        </p>
      </div>

      <div className="px-3.5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[12px] font-semibold text-ink">Agent and RAG evals</h3>
          <Badge variant="warning">{AGENT_EVALS_STATUS.label}</Badge>
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-ink-muted">
          {AGENT_EVALS_STATUS.detail}
        </p>
        <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">
          RAG evidence: {AGENT_EVALS_STATUS.ragDetail} Source:{" "}
          <span className="font-mono-data">{AGENT_EVALS_STATUS.ragSourcePath}</span>.
        </p>
      </div>
    </section>
  );
}

/** Live PyTorch-vs-baseline scores and the latest static evaluation report. */
export function RiskPanel({ predictions }: { predictions: readonly RiskPrediction[] }) {
  return (
    <div className="grid items-start gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <LiveRiskPanel predictions={predictions} />
      <EvalReportPanel />
    </div>
  );
}
