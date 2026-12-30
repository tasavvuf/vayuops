"use client";

import { MessageSquareText } from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { DECISIONS, REASON_LABELS, REASON_TAGS } from "@/lib/schemas";
import type { FeedbackDecision, FeedbackReasonTag, ObservabilitySummary } from "@/lib/types";

const TICK = {
  fill: "var(--ink-muted)",
  fontSize: 10,
  fontFamily: "var(--font-jetbrains-mono)",
};

const DECISION_LABELS: Record<FeedbackDecision, string> = {
  approve: "Approved",
  edit: "Edited",
  reject: "Rejected",
};

const DECISION_TONE: Record<FeedbackDecision, string> = {
  approve: "text-nominal",
  edit: "text-warning",
  reject: "text-critical-ink",
};

const REASON_TONE: Record<FeedbackReasonTag, string> = {
  good: "var(--nominal)",
  bad_retrieval: "var(--warning)",
  wrong_severity: "var(--warning)",
  hallucinated_sop: "var(--critical)",
  unsafe_action: "var(--critical)",
};

interface ReasonRow {
  tag: FeedbackReasonTag;
  label: string;
  count: number;
  fill: string;
}

function ReasonTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: ReasonRow }>;
}) {
  const row = active ? payload?.[0]?.payload : undefined;
  if (!row) return null;
  return (
    <div className="rounded-[2px] border border-hairline-strong bg-surface px-2.5 py-2 text-[11px] shadow-[0_4px_12px_rgba(0,0,0,0.35)]">
      <p className="text-ink">{row.label}</p>
      <p className="mt-0.5 font-mono-data text-ink-muted tabular-nums">
        {row.count} {row.count === 1 ? "decision" : "decisions"}
      </p>
    </div>
  );
}

/** Operator feedback counts and reason-tag chart from the summary. */
export function FeedbackPanel({ feedback }: { feedback: ObservabilitySummary["feedback"] }) {
  const rows: ReasonRow[] = REASON_TAGS.map((tag) => ({
    tag,
    label: REASON_LABELS[tag],
    count: feedback.by_reason_tag[tag] ?? 0,
    fill: REASON_TONE[tag],
  }));
  const summaryLabel = rows.map((row) => `${row.label}: ${row.count}`).join(", ");

  return (
    <section
      aria-label="Operator feedback"
      className="rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <MessageSquareText className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Operator feedback</h2>
        <Badge variant="secondary" className="ml-auto">
          {feedback.total} {feedback.total === 1 ? "decision" : "decisions"}
        </Badge>
      </header>

      <div className="border-b border-hairline px-3.5 py-3">
        <dl className="grid grid-cols-3 gap-px overflow-hidden rounded-[2px] bg-hairline">
          {DECISIONS.map((decision) => (
            <div key={decision} className="bg-surface-sunken px-2.5 py-2">
              <dt className="label-caps">{DECISION_LABELS[decision]}</dt>
              <dd
                className={`mt-1 font-mono-data text-[15px] leading-none tabular-nums ${DECISION_TONE[decision]}`}
              >
                {feedback.by_decision[decision] ?? 0}
              </dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono-data text-[10px] text-ink-faint tabular-nums">
          <span>exported to eval {feedback.exported_to_eval}</span>
          <span>pending export {feedback.pending_export}</span>
        </p>
      </div>

      {feedback.total === 0 ? (
        <div className="px-3.5 py-6">
          <p className="text-[12px] font-medium text-ink">No operator decisions yet</p>
          <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
            Approve, edit, or reject a draft in the approval queue and the decision will show up
            here with its reason tag.
          </p>
        </div>
      ) : (
        <div className="px-2.5 py-3">
          <div
            className="h-[190px] w-full"
            role="img"
            aria-label={`Feedback by reason tag. ${summaryLabel}.`}
          >
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={rows}
                layout="vertical"
                margin={{ top: 2, right: 18, bottom: 0, left: 0 }}
              >
                <CartesianGrid stroke="var(--hairline)" horizontal={false} />
                <XAxis
                  type="number"
                  allowDecimals={false}
                  tick={TICK}
                  tickLine={false}
                  axisLine={{ stroke: "var(--hairline)" }}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={108}
                  tick={TICK}
                  tickLine={false}
                  axisLine={{ stroke: "var(--hairline)" }}
                />
                <Tooltip content={<ReasonTooltip />} cursor={{ fill: "var(--surface-raised)" }} />
                <Bar dataKey="count" isAnimationActive={false} radius={[0, 2, 2, 0]}>
                  {rows.map((row) => (
                    <Cell key={row.tag} fill={row.fill} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <p className="mt-1 px-1 text-[10px] leading-relaxed text-ink-faint">
            Counts come from saved operator feedback. Tag a draft with a reason when approving,
            editing, or rejecting so exported eval cases keep the correction.
          </p>
        </div>
      )}
    </section>
  );
}
