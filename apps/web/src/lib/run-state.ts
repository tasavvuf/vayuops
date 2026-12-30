import type {
  AgentDoneFrame,
  AgentFinalPayload,
  AgentInterruptPayload,
  AgentRun,
  AgentRunStatus,
  AgentTraceEvent,
  WebhookDeliveryResult,
} from "./types";

/**
 * Pure state machine for one triage run as seen by the browser.
 *
 * Inputs are SSE `trace` frames, the terminal `done` frame, and polled
 * `AgentRun` snapshots after a dropped stream. The reducer dedupes by trace
 * sequence number so a reconnect that replays history is harmless.
 */

export type RunPhase =
  | "idle"
  | "streaming"
  | "reconnecting"
  | "awaiting_approval"
  | "approved"
  | "edited"
  | "rejected"
  | "completed"
  | "failed";

export interface RunStreamState {
  runId: string | null;
  threadId: string | null;
  phase: RunPhase;
  traces: AgentTraceEvent[];
  interrupt: AgentInterruptPayload | null;
  finalPayload: AgentFinalPayload | null;
  done: AgentDoneFrame | null;
  deliveries: WebhookDeliveryResult[];
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export const emptyRunStreamState: RunStreamState = {
  runId: null,
  threadId: null,
  phase: "idle",
  traces: [],
  interrupt: null,
  finalPayload: null,
  done: null,
  deliveries: [],
  error: null,
  startedAt: null,
  finishedAt: null,
};

export type RunStreamAction =
  | { type: "start"; at?: number }
  | { type: "trace"; event: AgentTraceEvent }
  | { type: "reconnecting"; message?: string }
  | { type: "polled"; run: AgentRun; reconnecting?: boolean; at?: number }
  | { type: "done"; frame: AgentDoneFrame; at?: number }
  | { type: "fail"; message: string; at?: number }
  | { type: "reset" };

export const RUN_PHASE_LABELS: Record<RunPhase, string> = {
  idle: "Idle",
  streaming: "Running",
  reconnecting: "Reconnecting",
  awaiting_approval: "Awaiting approval",
  approved: "Approved",
  edited: "Edited",
  rejected: "Rejected",
  completed: "Completed",
  failed: "Failed",
};

export function runPhaseForStatus(status: AgentRunStatus): RunPhase {
  return status === "running" ? "streaming" : status;
}

export function isTerminalPhase(phase: RunPhase): boolean {
  return (
    phase === "awaiting_approval" ||
    phase === "approved" ||
    phase === "edited" ||
    phase === "rejected" ||
    phase === "completed" ||
    phase === "failed"
  );
}

export function isActivePhase(phase: RunPhase): boolean {
  return phase === "streaming" || phase === "reconnecting";
}

/** Trace events merged by sequence number, oldest first. */
export function mergeTraces(
  existing: AgentTraceEvent[],
  incoming: AgentTraceEvent[],
): AgentTraceEvent[] {
  if (incoming.length === 0) return existing;
  const bySeq = new Map<number, AgentTraceEvent>();
  for (const event of existing) bySeq.set(event.seq, event);
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function runStreamReducer(state: RunStreamState, action: RunStreamAction): RunStreamState {
  switch (action.type) {
    case "reset":
      return emptyRunStreamState;

    case "start":
      return {
        ...emptyRunStreamState,
        phase: "streaming",
        startedAt: action.at ?? null,
      };

    case "trace": {
      const event = action.event;
      if (state.runId !== null && event.run_id && event.run_id !== state.runId) {
        return state;
      }
      if (state.traces.some((trace) => trace.seq === event.seq)) return state;

      let interrupt = state.interrupt;
      if (event.type === "interrupt" && event.payload) interrupt = event.payload;

      let finalPayload = state.finalPayload;
      if (event.type === "final" && event.final_payload) finalPayload = event.final_payload;

      let error = state.error;
      if (event.type === "error" && typeof event.message === "string") {
        error = event.message;
      }

      return {
        ...state,
        runId: state.runId ?? (event.run_id || null),
        threadId: state.threadId ?? (event.thread_id || null),
        traces: mergeTraces(state.traces, [event]),
        interrupt,
        finalPayload,
        error,
      };
    }

    case "reconnecting":
      return {
        ...state,
        phase: "reconnecting",
        error: action.message ?? state.error,
      };

    case "polled": {
      const { run } = action;
      const statusPhase = runPhaseForStatus(run.status);
      const phase =
        action.reconnecting && run.status === "running" ? "reconnecting" : statusPhase;
      const terminal = isTerminalPhase(phase);
      return {
        ...state,
        runId: run.id,
        threadId: run.thread_id,
        phase,
        traces: mergeTraces(state.traces, run.trace_events ?? []),
        interrupt: run.pending_interrupt ?? state.interrupt,
        finalPayload: run.final_payload ?? state.finalPayload,
        error: run.error ?? (phase === "reconnecting" ? state.error : null),
        startedAt: state.startedAt ?? (Number.isNaN(Date.parse(run.created_at)) ? null : Date.parse(run.created_at)),
        finishedAt: terminal ? (state.finishedAt ?? action.at ?? null) : null,
      };
    }

    case "done": {
      const { frame } = action;
      const phase = runPhaseForStatus(frame.status);
      return {
        ...state,
        runId: frame.run_id || state.runId,
        threadId: frame.thread_id || state.threadId,
        phase,
        interrupt: frame.interrupt ?? state.interrupt,
        finalPayload: frame.final_payload ?? state.finalPayload,
        done: frame,
        deliveries: frame.deliveries ?? [],
        error: frame.error ?? null,
        finishedAt: action.at ?? null,
      };
    }

    case "fail":
      return {
        ...state,
        phase: "failed",
        error: action.message,
        finishedAt: action.at ?? null,
      };

    default:
      return state;
  }
}

/** True when the run can still be decided (awaiting operator input). */
export function isAwaitingDecision(phase: RunPhase): boolean {
  return phase === "awaiting_approval";
}
