"use client";

import { useMemo } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  FileText,
  Loader2,
  PencilLine,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import DecryptedText from "@/components/DecryptedText";
import SpotlightCard from "@/components/SpotlightCard";
import { TraceList } from "@/components/trace-list";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { usePrefersReducedMotion } from "@/hooks/use-media-query";
import {
  actionParameterEntries,
  mutatingActions,
  RUN_STATUS_LABELS,
  runStatusTone,
  summarizeCitations,
} from "@/lib/decisions";
import {
  formatAge,
  formatMs,
  formatPercent,
  formatScore,
  formatTokens,
  formatUsd,
} from "@/lib/format";
import { riskClassLabel } from "@/lib/risk";
import { ACTION_DESCRIPTIONS, ACTION_LABELS } from "@/lib/schemas";
import type {
  AgentInterruptPayload,
  AgentRun,
  AgentRunStatus,
  EditedPlanPayload,
  FeedbackReasonTag,
  MockReceiverEvent,
  ProposedAction,
  RiskClass,
  WebhookDeliveryResult,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { CitationsSheet } from "./citations-sheet";
import { EditPlanPanel } from "./edit-plan-panel";
import { DeliveryReceipts } from "./receipts";

export interface DecisionProgress {
  decision: "approve" | "edit" | "reject";
  stream: "streaming" | "reconnecting";
  latest: string | null;
  startedAt: number;
}

type BadgeVariant = "secondary" | "warning" | "nominal" | "critical" | "outline";

const STATUS_WORDS: Record<AgentRunStatus, string> = {
  running: "RUNNING",
  awaiting_approval: "AWAITING",
  approved: "APPROVED",
  edited: "EDITED",
  rejected: "REJECTED",
  completed: "COMPLETED",
  failed: "FAILED",
};

const STATUS_COLORS: Record<AgentRunStatus, string> = {
  running: "var(--warning)",
  awaiting_approval: "var(--warning)",
  approved: "var(--nominal)",
  edited: "var(--nominal)",
  rejected: "var(--critical-ink)",
  completed: "var(--nominal)",
  failed: "var(--critical-ink)",
};

function severityVariant(severity: string | null | undefined): BadgeVariant {
  switch (severity) {
    case "critical":
      return "critical";
    case "high":
      return "warning";
    case "moderate":
      return "outline";
    default:
      return "secondary";
  }
}

function statusBadgeVariant(status: AgentRunStatus): BadgeVariant {
  const tone = runStatusTone(status);
  if (tone === "warning") return "warning";
  if (tone === "nominal") return "nominal";
  if (tone === "critical") return "critical";
  return "secondary";
}

function citationsForRun(run: AgentRun | null): AgentInterruptPayload["citations"] {
  if (!run) return [];
  if (run.status === "awaiting_approval") {
    return run.pending_interrupt?.citations ?? run.citations ?? [];
  }
  return run.final_payload?.citations ?? run.citations ?? [];
}

function ActionList({ actions }: { actions: readonly ProposedAction[] }) {
  if (actions.length === 0) {
    return (
      <p className="rounded-[2px] border border-dashed border-hairline px-3 py-3 text-[12px] text-ink-muted">
        No actions in this plan.
      </p>
    );
  }
  return (
    <ol className="space-y-2">
      {actions.map((action) => {
        const mutating = action.side_effect === "mutating";
        const params = actionParameterEntries(action);
        return (
          <li
            key={`${action.action_index}-${action.action_type}`}
            className={cn(
              "rounded-[4px] border bg-surface-sunken p-3",
              mutating ? "border-warning/35" : "border-hairline",
            )}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono-data text-[10px] text-ink-faint tabular-nums">
                #{action.action_index}
              </span>
              <span className="text-[13px] leading-tight font-medium text-ink">
                {ACTION_LABELS[action.action_type] ?? action.action_type}
              </span>
              <Badge variant={mutating ? "warning" : "secondary"} className="ml-auto">
                {mutating ? "mutating" : "read-only"}
              </Badge>
            </div>
            <p className="mt-1.5 text-[12px] leading-relaxed text-ink-muted">{action.reason}</p>
            <p className="mt-1 text-[11px] leading-snug text-ink-faint">
              {ACTION_DESCRIPTIONS[action.action_type] ?? ""}
            </p>
            {params.length > 0 ? (
              <dl className="mt-2 flex flex-wrap gap-1.5">
                {params.map(([key, value]) => (
                  <div
                    key={key}
                    className="inline-flex max-w-full items-center gap-1 rounded-[2px] border border-hairline bg-surface px-1.5 py-0.5 font-mono-data text-[10px]"
                  >
                    <dt className="text-ink-faint">{key}</dt>
                    <dd className="truncate text-ink-muted" title={value}>
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function RiskSnapshot({ risk }: { risk: AgentInterruptPayload["risk_comparison"] | null | undefined }) {
  if (!risk) return null;
  const score = risk.pytorch_score;
  const baseline = risk.rule_baseline_score;
  const hasAny =
    typeof score === "number" ||
    typeof baseline === "number" ||
    typeof risk.risk_class === "number" ||
    Boolean(risk.model_version);
  if (!hasAny) return null;
  const riskClass = typeof risk.risk_class === "number" ? (risk.risk_class as RiskClass) : null;
  return (
    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-hairline pt-2.5 font-mono-data text-[11px] sm:grid-cols-4">
      <div>
        <dt className="label-caps text-[9px]">PyTorch</dt>
        <dd className="mt-0.5 text-ink tabular-nums">
          {typeof score === "number" ? formatScore(score, 3) : "—"}
        </dd>
      </div>
      <div>
        <dt className="label-caps text-[9px]">Rule baseline</dt>
        <dd className="mt-0.5 text-ink tabular-nums">
          {typeof baseline === "number" ? formatScore(baseline, 3) : "—"}
        </dd>
      </div>
      <div>
        <dt className="label-caps text-[9px]">Risk class</dt>
        <dd className="mt-0.5 text-ink">{riskClassLabel(riskClass)}</dd>
      </div>
      <div className="min-w-0">
        <dt className="label-caps text-[9px]">Model</dt>
        <dd className="mt-0.5 truncate text-ink-muted" title={risk.model_version}>
          {risk.model_version ?? "—"}
        </dd>
      </div>
    </dl>
  );
}

function TraceDetails({ run }: { run: AgentRun }) {
  if (run.trace_events.length === 0) {
    return (
      <p className="mt-5 text-[11px] text-ink-faint">No trace events were recorded for this run.</p>
    );
  }
  return (
    <details className="group mt-5 rounded-[4px] border border-hairline bg-surface-sunken">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-[12px] text-ink-muted hover:text-ink [&::-webkit-details-marker]:hidden">
        <ChevronDown
          className="size-3.5 transition-transform duration-120 group-open:rotate-180"
          strokeWidth={1.5}
          aria-hidden="true"
        />
        <span className="label-caps">Run trace</span>
        <span className="ml-auto font-mono-data text-[11px] text-ink-faint tabular-nums">
          {run.trace_events.length} events
        </span>
      </summary>
      <div className="border-t border-hairline p-3">
        <TraceList events={run.trace_events} maxRawHeightClass="max-h-56" />
      </div>
    </details>
  );
}

function DecisionKey({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="ml-1 rounded-[2px] border border-current/25 px-1 font-mono-data text-[10px] opacity-70">
      {children}
    </kbd>
  );
}

export interface QueueReviewProps {
  run: AgentRun | null;
  siteName: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  now: number;
  canOperate: boolean;
  editing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSubmitEdit: (reasonTag: FeedbackReasonTag, notes: string, payload: EditedPlanPayload) => void;
  onOpenApprove: () => void;
  onOpenReject: () => void;
  deciding: DecisionProgress | null;
  decisionError: string | null;
  onReload: () => void;
  deliveries: readonly WebhookDeliveryResult[];
  deliveriesError: string | null;
  deliveriesLoading: boolean;
  mockEvents: readonly MockReceiverEvent[];
  mockError: string | null;
  citationsOpen: boolean;
  onCitationsOpenChange: (open: boolean) => void;
  nextAwaiting: { id: string; siteName: string } | null;
  onSelectRun: (id: string) => void;
}

/** Right-hand review surface for one approval draft or decided run. */
export function QueueReview({
  run,
  siteName,
  loading,
  error,
  onRetry,
  now,
  canOperate,
  editing,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onOpenApprove,
  onOpenReject,
  deciding,
  decisionError,
  onReload,
  deliveries,
  deliveriesError,
  deliveriesLoading,
  mockEvents,
  mockError,
  citationsOpen,
  onCitationsOpenChange,
  nextAwaiting,
  onSelectRun,
}: QueueReviewProps) {
  const reduceMotion = usePrefersReducedMotion();
  const citations = useMemo(() => citationsForRun(run), [run]);
  const citationSummary = useMemo(() => summarizeCitations(citations), [citations]);

  if (loading && !run) {
    return (
      <div
        className="space-y-4 px-4 py-5 sm:px-5"
        aria-busy="true"
        aria-label="Loading run"
      >
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="mt-4 h-28 w-full" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-20 w-full" />
      </div>
    );
  }

  if (!run) {
    if (error) {
      return (
        <div className="flex h-full items-center justify-center p-6">
          <div
            role="alert"
            className="w-full max-w-sm rounded-[4px] border border-critical/40 bg-surface p-4"
          >
            <p className="label-caps text-critical-ink">Run unavailable</p>
            <p className="mt-1.5 text-[12px] leading-relaxed text-ink-muted">{error}</p>
            <Button variant="outline" size="sm" className="mt-3" onClick={onRetry}>
              <RefreshCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              Retry
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="hairline-grid flex h-full items-center justify-center p-6">
        <div className="max-w-xs text-center">
          <p className="label-caps">Review pane</p>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
            Select a draft from the queue, or press{" "}
            <span className="font-mono-data text-ink">J</span> /{" "}
            <span className="font-mono-data text-ink">K</span> to move through the list.
          </p>
        </div>
      </div>
    );
  }

  const statusColor = STATUS_COLORS[run.status];
  const statusLabel = RUN_STATUS_LABELS[run.status];
  const interrupt = run.pending_interrupt;
  const final = run.final_payload;
  const awaiting = run.status === "awaiting_approval";
  const busy = deciding !== null;
  const activeStep =
    deciding?.stream === "reconnecting"
      ? "Stream interrupted — checking the run status…"
      : deciding
        ? `Applying ${deciding.decision} decision…`
        : null;

  const header = (
    <header className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="label-caps">{awaiting ? "Draft review" : "Run record"}</p>
        <h1 className="mt-1 truncate text-[18px] leading-tight font-semibold tracking-[-0.01em] text-ink">
          {siteName}
        </h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-data text-[11px] text-ink-muted">
          <span className="max-w-40 truncate" title={run.id}>
            {run.id.slice(0, 12)}
          </span>
          <span className="text-ink-faint" aria-hidden="true">
            ·
          </span>
          <span>{formatAge(run.created_at, now)}</span>
          {run.trigger_reason ? (
            <>
              <span className="text-ink-faint" aria-hidden="true">
                ·
              </span>
              <span>{run.trigger_reason.replace(/_/g, " ")}</span>
            </>
          ) : null}
        </p>
        {run.query?.trim() ? (
          <p className="mt-1.5 line-clamp-2 text-[12px] leading-snug text-ink-muted">
            &ldquo;{run.query.trim()}&rdquo;
          </p>
        ) : null}
      </div>
      <div className="shrink-0 text-right">
        <p className="label-caps">Status</p>
        <p
          className="mt-1 font-mono-data text-[13px] leading-none font-semibold tracking-[0.06em]"
          style={{ color: statusColor }}
        >
          <span className="sr-only">{statusLabel}</span>
          {reduceMotion ? (
            <span aria-hidden="true">{STATUS_WORDS[run.status]}</span>
          ) : (
            <span aria-hidden="true">
              <DecryptedText
                key={run.status}
                text={STATUS_WORDS[run.status]}
                animateOn="view"
                speed={28}
                maxIterations={12}
                useOriginalCharsOnly
                characters="ABCDEFGHIJKLMNOPQRSTUVWXYZ"
                className="font-mono-data"
                encryptedClassName="opacity-45"
              />
            </span>
          )}
        </p>
      </div>
    </header>
  );

  const banners = (
    <>
      {deciding ? (
        <div
          role="status"
          aria-live="polite"
          className="mt-4 flex items-start gap-2 rounded-[2px] border border-warning/40 bg-warning/[0.07] px-3 py-2 text-[12px] text-warning"
        >
          <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin" strokeWidth={1.5} aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-medium">{activeStep}</p>
            {deciding.latest ? (
              <p className="mt-0.5 truncate font-mono-data text-[11px] text-ink-muted">
                {deciding.latest}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {decisionError ? (
        <div
          role="alert"
          className="mt-4 rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2.5"
        >
          <p className="text-[12px] leading-relaxed text-critical-ink">{decisionError}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button variant="outline" size="xs" onClick={onReload}>
              <RefreshCw className="size-3" strokeWidth={1.5} aria-hidden="true" />
              Reload run
            </Button>
          </div>
        </div>
      ) : null}

      {error && run ? (
        <p
          role="alert"
          className="mt-4 rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2 text-[12px] text-critical-ink"
        >
          {error}
        </p>
      ) : null}
    </>
  );

  const citationsButton = (
    <Button variant="outline" size="sm" onClick={() => onCitationsOpenChange(true)}>
      <FileText className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
      Citations ({citations.length})
      {citationSummary.flagged > 0 ? (
        <Badge variant="critical">{citationSummary.flagged} flagged</Badge>
      ) : null}
    </Button>
  );

  let body: React.ReactNode;

  if (awaiting) {
    if (!interrupt) {
      body = (
        <div className="mt-4 rounded-[4px] border border-warning/40 bg-warning/[0.06] p-4">
          <p className="text-[13px] leading-relaxed text-ink">
            This run is marked awaiting approval, but the draft payload is missing from the
            record.
          </p>
          <Button variant="outline" size="sm" className="mt-3" onClick={onReload}>
            <RefreshCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            Reload run
          </Button>
        </div>
      );
    } else if (editing) {
      body = (
        <div className="mt-4">
          <EditPlanPanel
            key={run.id}
            interrupt={interrupt}
            submitting={busy}
            onCancel={onCancelEdit}
            onSubmit={onSubmitEdit}
          />
        </div>
      );
    } else {
      const mutatingCount = mutatingActions(interrupt.proposed_actions).length;
      body = (
        <>
          <SpotlightCard
            intensity={0.08}
            spotlightColor="#e59a3c"
            spotlightSize={280}
            softness={0.75}
            borderGlow={0.16}
            proximity={120}
            flare={false}
            grain={0}
            theme="dark"
            className="mt-4 rounded-[4px]! p-3.5!"
            style={
              {
                "--spotlight-card-surface": "var(--surface-raised)",
                "--spotlight-card-border": "var(--hairline)",
                "--spotlight-card-shadow": "none",
              } as React.CSSProperties
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={severityVariant(interrupt.severity)}>
                {interrupt.severity} severity
              </Badge>
              <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
                confidence {formatPercent(interrupt.confidence)}
              </span>
              {interrupt.insufficient_sop_evidence ? (
                <Badge variant="warning">
                  <AlertTriangle className="size-3" strokeWidth={1.5} aria-hidden="true" />
                  SOP evidence thin
                </Badge>
              ) : null}
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-ink">{interrupt.summary}</p>
            <RiskSnapshot risk={interrupt.risk_comparison} />
          </SpotlightCard>

          {interrupt.insufficient_sop_evidence ? (
            <p className="mt-2 text-[11px] leading-relaxed text-warning">
              Retrieval flagged insufficient SOP evidence for this site and hazard. Treat the
              draft as under-supported and check the citations before approving.
            </p>
          ) : null}

          <section className="mt-5">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h2 className="label-caps">Proposed actions</h2>
              <span className="font-mono-data text-[11px] text-ink-faint tabular-nums">
                {interrupt.proposed_actions.length}
              </span>
              {mutatingCount > 0 ? (
                <Badge variant="warning" className="ml-auto">
                  {mutatingCount} mutating
                </Badge>
              ) : (
                <Badge variant="secondary" className="ml-auto">
                  read-only plan
                </Badge>
              )}
            </div>
            <ActionList actions={interrupt.proposed_actions} />
          </section>

          {interrupt.uncertainty_notes.length > 0 ? (
            <section className="mt-5">
              <h2 className="label-caps mb-2">Uncertainty notes</h2>
              <ul className="list-disc space-y-1 rounded-[4px] border border-hairline bg-surface-sunken py-2.5 pr-3 pl-7 text-[12px] leading-relaxed text-ink-muted">
                {interrupt.uncertainty_notes.map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            </section>
          ) : null}

          <div className="mt-4 flex flex-wrap items-center gap-2">{citationsButton}</div>

          <section
            aria-label="Decision actions"
            className="mt-5 rounded-[4px] border border-hairline bg-surface-sunken p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={onOpenApprove} disabled={!canOperate || busy}>
                <Check className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Approve
                <DecisionKey>A</DecisionKey>
              </Button>
              <Button variant="outline" size="sm" onClick={onStartEdit} disabled={!canOperate || busy}>
                <PencilLine className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Edit
                <DecisionKey>E</DecisionKey>
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={onOpenReject}
                disabled={!canOperate || busy}
                className="border-critical/40 text-critical-ink hover:bg-critical/10 hover:text-critical-ink"
              >
                <ShieldAlert className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Reject
                <DecisionKey>R</DecisionKey>
              </Button>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
              {canOperate
                ? "Approving or editing dispatches webhooks for the mutating actions in the final plan. Rejecting withholds everything."
                : "Viewer role can read drafts, citations, and traces but cannot decide runs."}
            </p>
          </section>
        </>
      );
    }
  } else {
    const severity = final?.severity ?? run.severity ?? interrupt?.severity ?? null;
    const summary = final?.summary ?? run.summary ?? interrupt?.summary ?? null;
    const decision = final?.operator_decision ?? null;
    const approvedActions = final?.approved_actions ?? [];
    const withheld = final?.withheld_mutating_actions ?? [];
    const risk = final?.risk_comparison ?? interrupt?.risk_comparison ?? null;
    const modelUsed = final?.model_used ?? run.model_used;
    const tokens =
      final && final.prompt_tokens + final.completion_tokens > 0
        ? final.prompt_tokens + final.completion_tokens
        : run.prompt_tokens + run.completion_tokens;
    const cost = final?.estimated_cost_usd ?? run.estimated_cost_usd;
    const latency = final?.total_latency_ms ?? run.total_latency_ms;
    const showReceipts = run.status !== "running";

    body = (
      <>
        {run.status === "running" ? (
          <div className="mt-4 flex items-start gap-2 rounded-[2px] border border-warning/40 bg-warning/[0.07] px-3 py-2 text-[12px] text-warning">
            <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin" strokeWidth={1.5} aria-hidden="true" />
            <p className="leading-relaxed">
              This run is still marked running on the gateway. Reload to check whether it settled
              or is waiting for approval.
            </p>
          </div>
        ) : null}

        {run.status === "failed" || run.error ? (
          <p
            role="alert"
            className="mt-4 rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2 text-[12px] leading-relaxed text-critical-ink"
          >
            {run.error ?? "The run failed before producing a plan."}
          </p>
        ) : null}

        <div className="mt-4 rounded-[4px] border border-hairline bg-surface-sunken p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={statusBadgeVariant(run.status)}>{statusLabel}</Badge>
            {severity ? (
              <Badge variant={severityVariant(severity)}>{severity} severity</Badge>
            ) : null}
            {decision ? (
              <span className="font-mono-data text-[11px] text-ink-muted">
                operator {decision.decision}
                {decision.reason_tag ? ` · ${decision.reason_tag.replace(/_/g, " ")}` : ""}
              </span>
            ) : null}
            {run.updated_at ? (
              <span className="ml-auto font-mono-data text-[10px] text-ink-faint tabular-nums">
                {formatAge(run.updated_at, now)}
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-ink">
            {summary ?? "No summary was recorded for this run."}
          </p>
          {decision?.notes ? (
            <p className="mt-2 border-l-2 border-hairline-strong pl-2.5 text-[12px] leading-relaxed text-ink-muted">
              &ldquo;{decision.notes}&rdquo;
            </p>
          ) : null}
          {withheld.length > 0 ? (
            <p className="mt-2 text-[11px] leading-relaxed text-warning">
              {withheld.length} mutating {withheld.length === 1 ? "action was" : "actions were"}{" "}
              withheld.
            </p>
          ) : null}
          <RiskSnapshot risk={risk} />
          {final ? (
            <p className="mt-3 border-t border-hairline pt-2 font-mono-data text-[10px] text-ink-faint tabular-nums">
              {modelUsed ?? "model n/a"} · {formatTokens(tokens)} tokens · {formatUsd(cost)} ·{" "}
              {formatMs(latency)}
            </p>
          ) : null}
        </div>

        {approvedActions.length > 0 ? (
          <section className="mt-5">
            <div className="mb-2 flex items-center gap-2">
              <h2 className="label-caps">Final actions</h2>
              <span className="font-mono-data text-[11px] text-ink-faint tabular-nums">
                {approvedActions.length}
              </span>
            </div>
            <ActionList actions={approvedActions} />
          </section>
        ) : final?.disposition === "rejected" ? (
          <p className="mt-4 rounded-[2px] border border-hairline bg-surface-sunken px-3 py-2.5 text-[12px] leading-relaxed text-ink-muted">
            Every action in this draft was withheld. Nothing was sent to a webhook endpoint.
          </p>
        ) : null}

        {citations.length > 0 ? (
          <div className="mt-4 flex flex-wrap items-center gap-2">{citationsButton}</div>
        ) : null}

        {showReceipts ? (
          <section className="mt-5 border-t border-hairline pt-4" aria-label="Delivery receipts">
            <DeliveryReceipts
              deliveries={deliveries}
              deliveriesError={deliveriesError}
              loading={deliveriesLoading}
              mockEvents={mockEvents}
              mockError={mockError}
            />
          </section>
        ) : null}

        {nextAwaiting ? (
          <div className="mt-5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onSelectRun(nextAwaiting.id)}
              disabled={busy}
            >
              Next awaiting: {nextAwaiting.siteName}
              <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              <DecisionKey>J</DecisionKey>
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div className="scrollbar-thin h-full min-h-0 overflow-y-auto bg-surface">
      <div className="px-4 py-4 sm:px-5">
        {header}
        {banners}
        {body}
        <TraceDetails run={run} />
      </div>
      <CitationsSheet
        open={citationsOpen}
        onOpenChange={onCitationsOpenChange}
        citations={citations}
      />
    </div>
  );
}
