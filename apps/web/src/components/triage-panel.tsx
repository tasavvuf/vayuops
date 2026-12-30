"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Loader2, Play, Square } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TraceList } from "@/components/trace-list";
import { useNowSeconds } from "@/hooks/use-now";
import { errorMessage, isAbortError } from "@/lib/api";
import { formatElapsed } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import {
  RUN_PHASE_LABELS,
  emptyRunStreamState,
  isActivePhase,
  runStreamReducer,
  type RunPhase,
} from "@/lib/run-state";
import { parseFrameJson, readSseFrames } from "@/lib/sse";
import type {
  AgentDoneFrame,
  AgentRunStatus,
  AgentTraceEvent,
  WebhookDeliveryResult,
} from "@/lib/types";

const POLL_INTERVAL_MS = 2_500;
const POLL_MAX_FAILURES = 5;
const POLL_MAX_MS = 5 * 60 * 1000;

type BadgeVariant = "secondary" | "warning" | "nominal" | "critical";

function phaseBadge(phase: RunPhase): { variant: BadgeVariant; label: string } {
  switch (phase) {
    case "streaming":
      return { variant: "warning", label: RUN_PHASE_LABELS[phase] };
    case "reconnecting":
      return { variant: "warning", label: RUN_PHASE_LABELS[phase] };
    case "awaiting_approval":
      return { variant: "warning", label: RUN_PHASE_LABELS[phase] };
    case "approved":
    case "edited":
    case "completed":
      return { variant: "nominal", label: RUN_PHASE_LABELS[phase] };
    case "rejected":
    case "failed":
      return { variant: "critical", label: RUN_PHASE_LABELS[phase] };
    default:
      return { variant: "secondary", label: RUN_PHASE_LABELS[phase] };
  }
}

function kindForStatus(status: AgentRunStatus): AgentDoneFrame["kind"] {
  if (status === "failed") return "failed";
  if (status === "completed") return "completed";
  return "interrupted";
}

function DeliverySummary({ deliveries }: { deliveries: readonly WebhookDeliveryResult[] }) {
  const sent = deliveries.filter((item) => !item.skipped);
  if (sent.length === 0) return null;
  return (
    <ul className="mt-3 space-y-1.5">
      {sent.map((item) => (
        <li
          key={item.id || `${item.action_index}-${item.endpoint_url}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-hairline bg-surface-sunken px-2.5 py-1.5 text-[12px]"
        >
          <span className="min-w-0 truncate text-ink">
            #{item.action_index} {item.action_type.replace(/_/g, " ")}
          </span>
          <span className="flex items-center gap-2">
            <Badge
              variant={
                item.status === "delivered"
                  ? "nominal"
                  : item.status === "failed"
                    ? "critical"
                    : "warning"
              }
            >
              {item.status}
            </Badge>
            <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
              {item.response_code ?? "no response"} · {item.attempts}{" "}
              {item.attempts === 1 ? "attempt" : "attempts"}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Starts a triage run for one site and follows its SSE trace. If the stream
 * drops, the panel polls `GET /api/runs/:id` and fetches deliveries once the
 * run reaches a terminal state.
 */
export function TriagePanel({
  siteId,
  siteName,
  canRun,
  onSettled,
}: {
  siteId: string;
  siteName: string;
  canRun: boolean;
  onSettled?: (runId: string, status: AgentRunStatus) => void;
}) {
  const router = useRouter();
  const [state, dispatch] = useReducer(runStreamReducer, emptyRunStreamState);
  const [query, setQuery] = useState("");
  const [starting, setStarting] = useState(false);
  const now = useNowSeconds();

  const streamAbort = useRef<AbortController | null>(null);
  const pollAbort = useRef<AbortController | null>(null);
  const settledRef = useRef(onSettled);

  useEffect(() => {
    settledRef.current = onSettled;
  }, [onSettled]);

  const stopPolling = useCallback(() => {
    pollAbort.current?.abort();
    pollAbort.current = null;
  }, []);

  useEffect(() => {
    return () => {
      streamAbort.current?.abort();
      pollAbort.current?.abort();
    };
  }, []);

  /** Poll a run we already know about until it leaves `running` or fails. */
  const reconcile = useCallback(
    (runId: string) => {
      stopPolling();
      const controller = new AbortController();
      pollAbort.current = controller;
      const startedAt = Date.now();
      let failures = 0;
      let inFlight = false;

      const poll = async () => {
        if (controller.signal.aborted || inFlight) return;
        if (document.visibilityState !== "visible") return;
        inFlight = true;
        try {
          const run = await gateway.getRun(runId, controller.signal);
          if (controller.signal.aborted) return;
          failures = 0;
          if (run.status === "running") {
            dispatch({
              type: "polled",
              run,
              reconnecting: true,
              at: Date.now(),
            });
            if (Date.now() - startedAt > POLL_MAX_MS) {
              stopPolling();
              dispatch({
                type: "fail",
                message: `Run ${runId} is still marked running on the server. Check the approval queue for updates.`,
              });
            }
            return;
          }

          let deliveries: WebhookDeliveryResult[] = [];
          try {
            deliveries = (await gateway.listRunDeliveries(runId, controller.signal)).deliveries;
          } catch (error) {
            if (isAbortError(error)) return;
          }
          if (controller.signal.aborted) return;
          dispatch({
            type: "done",
            frame: {
              run_id: run.id,
              thread_id: run.thread_id,
              status: run.status,
              kind: kindForStatus(run.status),
              interrupt: run.pending_interrupt ?? null,
              final_payload: run.final_payload ?? null,
              error: run.error ?? null,
              deliveries,
            },
            at: Date.now(),
          });
          stopPolling();
          settledRef.current?.(run.id, run.status);
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) return;
          failures += 1;
          if (failures >= POLL_MAX_FAILURES) {
            stopPolling();
            dispatch({
              type: "fail",
              message: `Lost contact with the gateway while checking run ${runId}: ${errorMessage(error)}`,
            });
          } else {
            dispatch({
              type: "reconnecting",
              message: `Stream interrupted. Retrying run status (${failures}/${POLL_MAX_FAILURES})…`,
            });
          }
        } finally {
          inFlight = false;
        }
      };

      void poll();
      const interval = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
      controller.signal.addEventListener("abort", () => window.clearInterval(interval), {
        once: true,
      });
    },
    [stopPolling],
  );

  const startRun = useCallback(async () => {
    if (!canRun || starting || isActivePhase(state.phase)) return;
    streamAbort.current?.abort();
    stopPolling();
    const controller = new AbortController();
    streamAbort.current = controller;

    setStarting(true);
    dispatch({ type: "start", at: Date.now() });

    let runId: string | null = null;
    let sawDone = false;
    try {
      const response = await gateway.streamRun(
        {
          site_id: siteId,
          query: query.trim() ? query.trim() : null,
          trigger_reason: "manual_triage",
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setStarting(false);
      if (!response.body) throw new Error("Gateway returned no response stream.");

      for await (const frame of readSseFrames(response.body, controller.signal)) {
        if (frame.event === "trace") {
          const event = parseFrameJson<AgentTraceEvent>(frame);
          if (!event) continue;
          if (event.run_id) runId = event.run_id;
          dispatch({ type: "trace", event });
        } else if (frame.event === "done") {
          const done = parseFrameJson<AgentDoneFrame>(frame);
          if (!done) continue;
          sawDone = true;
          runId = done.run_id || runId;
          dispatch({ type: "done", frame: done, at: Date.now() });
          settledRef.current?.(done.run_id, done.status);
        }
      }
      if (controller.signal.aborted) return;
      if (!sawDone) {
        if (runId) {
          dispatch({
            type: "reconnecting",
            message: "Stream ended before the final frame. Checking run status…",
          });
          reconcile(runId);
        } else {
          dispatch({
            type: "fail",
            message: "The stream closed before the gateway sent a run id.",
          });
        }
      }
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) return;
      if (runId) {
        dispatch({
          type: "reconnecting",
          message: `Stream dropped: ${errorMessage(error)}`,
        });
        reconcile(runId);
      } else {
        dispatch({ type: "fail", message: errorMessage(error) });
      }
    } finally {
      if (!controller.signal.aborted) setStarting(false);
    }
  }, [canRun, query, reconcile, siteId, starting, state.phase, stopPolling]);

  const stopWatching = () => {
    streamAbort.current?.abort();
    stopPolling();
    setStarting(false);
    dispatch({ type: "reset" });
    toast.message("Stopped watching this run", {
      description: "It keeps running on the gateway and will appear in the queue if it needs approval.",
    });
  };

  const active = isActivePhase(state.phase);
  const badge = phaseBadge(state.phase);
  const interrupt = state.interrupt;
  const finalPayload = state.finalPayload;
  const mutatingCount = interrupt
    ? interrupt.proposed_actions.filter((action) => action.side_effect === "mutating").length
    : 0;
  const canStart = canRun && !starting && !active;
  const buttonLabel =
    state.phase === "idle" || state.phase === "failed" || state.phase === "rejected"
      ? "Run triage"
      : active
        ? "Running…"
        : "Run again";

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="label-caps">Triage run</h3>
        <Badge variant={badge.variant}>{badge.label}</Badge>
        {active && state.startedAt && now > 0 ? (
          <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
            {formatElapsed(state.startedAt, now)}
          </span>
        ) : null}
        {state.runId ? (
          <span className="ml-auto max-w-full truncate font-mono-data text-[10px] text-ink-faint">
            run {state.runId}
          </span>
        ) : null}
      </div>

      <div className="mt-3 space-y-1.5">
        <Label htmlFor={`triage-query-${siteId}`} className="text-[12px] text-ink-muted">
          Optional focus for the agent
        </Label>
        <Input
          id={`triage-query-${siteId}`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          maxLength={2000}
          disabled={active}
          placeholder="e.g. crane tie-down and yard flooding for the next 12 hours"
          className="h-9 bg-surface-sunken text-[13px]"
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button onClick={() => void startRun()} disabled={!canStart} size="sm">
          {active || starting ? (
            <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <Play className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          )}
          {starting && state.phase === "idle" ? "Starting…" : buttonLabel}
        </Button>
        {active ? (
          <Button variant="ghost" size="sm" onClick={stopWatching} className="text-ink-muted">
            <Square className="size-3" strokeWidth={1.5} aria-hidden="true" />
            Stop watching
          </Button>
        ) : null}
        {!canRun ? (
          <span className="text-[11px] text-ink-muted">
            Viewer role can follow traces but cannot start runs.
          </span>
        ) : null}
      </div>

      <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
        Read-only tools run immediately. Any mutating action stops at the approval gate in the
        queue before the gateway sends a webhook.
      </p>

      {state.error ? (
        <p
          role="alert"
          className="mt-3 rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2 text-[12px] leading-relaxed text-critical-ink"
        >
          {state.error}
        </p>
      ) : null}

      {state.phase === "awaiting_approval" && interrupt ? (
        <div className="mt-3 rounded-[2px] border border-warning/40 bg-warning/[0.06] p-3">
          <p className="text-[13px] leading-relaxed text-ink">{interrupt.summary}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-data text-[11px] text-ink-muted">
            <span>severity {interrupt.severity}</span>
            <span>
              {interrupt.proposed_actions.length} actions · {mutatingCount} mutating
            </span>
            <span>{interrupt.citations.length} citations</span>
          </div>
          {interrupt.uncertainty_notes.length > 0 ? (
            <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[12px] text-ink-muted">
              {interrupt.uncertainty_notes.slice(0, 3).map((note, index) => (
                <li key={index}>{note}</li>
              ))}
            </ul>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            className="mt-3"
            onClick={() => router.push(`/queue?run=${encodeURIComponent(state.runId ?? "")}`)}
          >
            Review in approval queue
            <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {finalPayload &&
      (state.phase === "approved" ||
        state.phase === "edited" ||
        state.phase === "completed" ||
        state.phase === "rejected") ? (
        <div className="mt-3 rounded-[2px] border border-hairline bg-surface-sunken p-3">
          <p className="text-[13px] leading-relaxed text-ink">{finalPayload.summary}</p>
          <p className="mt-2 font-mono-data text-[11px] text-ink-muted">
            {finalPayload.disposition.replace(/_/g, " ")} · {finalPayload.approved_actions.length}{" "}
            approved actions · withheld {finalPayload.withheld_mutating_actions.length}
            {finalPayload.model_used ? ` · ${finalPayload.model_used}` : ""}
          </p>
          <DeliverySummary deliveries={state.deliveries} />
          <Button
            size="sm"
            variant="ghost"
            className="mt-2 -ml-2 text-ink-muted"
            onClick={() => router.push("/queue")}
          >
            Open approval queue
            <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {state.traces.length > 0 || active ? (
        <div className="mt-4">
          <p className="label-caps mb-2">Live trace</p>
          <TraceList
            events={state.traces}
            active={active}
            maxRawHeightClass="max-h-52"
          />
        </div>
      ) : (
        <p className="mt-4 rounded-[2px] border border-dashed border-hairline px-3 py-3 text-[12px] leading-relaxed text-ink-muted">
          Start a run to watch the graph work through {siteName}: gather context, score risk,
          retrieve SOP evidence, draft a plan, and pause at the approval gate when needed.
        </p>
      )}
    </div>
  );
}
