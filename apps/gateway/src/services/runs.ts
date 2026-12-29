import { randomUUID } from "node:crypto";
import type { GatewayConfig } from "../config.js";
import { parseJson, toIso, toNumber, type Db } from "../db.js";
import { HttpError, isForeignKeyViolation } from "../errors.js";
import { assertWithinBudget } from "./budget.js";
import type { AiServiceClient, AiSite } from "./ai-client.js";
import { getWorkspaceById } from "./accounts.js";

export const RUN_STATUSES = [
  "running",
  "awaiting_approval",
  "approved",
  "edited",
  "rejected",
  "completed",
  "failed",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  "approved",
  "edited",
  "rejected",
  "completed",
  "failed",
];

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value);
}

export interface AgentRun {
  id: string;
  workspace_id: string | null;
  thread_id: string;
  site_id: string | null;
  trigger_event_id: string | null;
  status: RunStatus;
  trigger_reason: string | null;
  query: string | null;
  summary: string | null;
  severity: string | null;
  model_used: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
  ttft_ms: number | null;
  total_latency_ms: number | null;
  proposed_actions: unknown[];
  citations: unknown[];
  trace_events: unknown[];
  pending_interrupt: Record<string, unknown> | null;
  final_payload: Record<string, unknown> | null;
  error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface CreateRunInput {
  site_id: string;
  trigger_event_id?: string | null;
  trigger_reason?: string | null;
  query?: string | null;
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : toNumber(value);
}

function mapRun(row: Record<string, unknown>): AgentRun {
  const status = String(row.status);
  if (!isRunStatus(status)) throw new Error(`unexpected agent run status: ${status}`);
  return {
    id: String(row.id),
    workspace_id: nullableString(row.workspace_id),
    thread_id: String(row.thread_id),
    site_id: nullableString(row.site_id),
    trigger_event_id: nullableString(row.trigger_event_id),
    status,
    trigger_reason: nullableString(row.trigger_reason),
    query: nullableString(row.query),
    summary: nullableString(row.summary),
    severity: nullableString(row.severity),
    model_used: nullableString(row.model_used),
    prompt_tokens: toNumber(row.prompt_tokens),
    completion_tokens: toNumber(row.completion_tokens),
    estimated_cost_usd: toNumber(row.estimated_cost_usd),
    ttft_ms: nullableNumber(row.ttft_ms),
    total_latency_ms: nullableNumber(row.total_latency_ms),
    proposed_actions: parseJson<unknown[]>(row.proposed_actions, []),
    citations: parseJson<unknown[]>(row.citations, []),
    trace_events: parseJson<unknown[]>(row.trace_events, []),
    pending_interrupt: parseJson<Record<string, unknown> | null>(row.pending_interrupt, null),
    final_payload: parseJson<Record<string, unknown> | null>(row.final_payload, null),
    error: nullableString(row.error),
    created_by: nullableString(row.created_by),
    created_at: toIso(row.created_at) ?? "",
    updated_at: toIso(row.updated_at) ?? "",
    completed_at: toIso(row.completed_at),
  };
}

export function publicRun(
  run: AgentRun,
  options: { includeTrace?: boolean; includeFinalPayload?: boolean } = {},
): Record<string, unknown> {
  const { trace_events, final_payload, ...rest } = run;
  const payload: Record<string, unknown> = { ...rest };
  if (options.includeTrace !== false) payload.trace_events = trace_events;
  if (options.includeFinalPayload !== false) payload.final_payload = final_payload;
  return payload;
}

/**
 * In-memory view of what the stream has told us about a run so far. It is
 * persisted at meaningful checkpoints (interrupt, final, done) and when the
 * stream ends.
 */
export interface RunStreamState {
  traceEvents: unknown[];
  status: RunStatus;
  model_used: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
  ttft_ms: number | null;
  total_latency_ms: number | null;
  proposed_actions: unknown[];
  citations: unknown[];
  pending_interrupt: Record<string, unknown> | null;
  summary: string | null;
  severity: string | null;
  final_payload: Record<string, unknown> | null;
  error: string | null;
}

export function createStreamState(run: AgentRun): RunStreamState {
  return {
    traceEvents: [...run.trace_events],
    status: run.status,
    model_used: run.model_used,
    prompt_tokens: run.prompt_tokens,
    completion_tokens: run.completion_tokens,
    estimated_cost_usd: run.estimated_cost_usd,
    ttft_ms: run.ttft_ms,
    total_latency_ms: run.total_latency_ms,
    proposed_actions: [...run.proposed_actions],
    citations: [...run.citations],
    pending_interrupt: run.pending_interrupt,
    summary: run.summary,
    severity: run.severity,
    final_payload: run.final_payload,
    error: run.error,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function applyPlanFields(state: RunStreamState, payload: Record<string, unknown>): void {
  if (Array.isArray(payload.proposed_actions)) state.proposed_actions = payload.proposed_actions;
  if (Array.isArray(payload.citations)) state.citations = payload.citations;
  if (typeof payload.summary === "string") state.summary = payload.summary;
  if (typeof payload.severity === "string") state.severity = payload.severity;
}

export function applyFinalMeta(state: RunStreamState, finalPayload: Record<string, unknown>): void {
  if (typeof finalPayload.model_used === "string") state.model_used = finalPayload.model_used;
  const promptTokens = numberOrNull(finalPayload.prompt_tokens);
  if (promptTokens !== null) state.prompt_tokens = promptTokens;
  const completionTokens = numberOrNull(finalPayload.completion_tokens);
  if (completionTokens !== null) state.completion_tokens = completionTokens;
  const cost = numberOrNull(finalPayload.estimated_cost_usd);
  if (cost !== null) state.estimated_cost_usd = cost;
  const ttft = numberOrNull(finalPayload.ttft_ms);
  if (ttft !== null) state.ttft_ms = ttft;
  const latency = numberOrNull(finalPayload.total_latency_ms);
  if (latency !== null) state.total_latency_ms = latency;
}

/**
 * Fold a snapshot from the AI service (`GET /agent/runs/{thread_id}`) into the
 * stream state. Used when a client disconnects before the done frame arrives.
 */
export function applyAgentSnapshot(state: RunStreamState, snapshot: Record<string, unknown>): void {
  const interrupt = isRecord(snapshot.interrupt) ? snapshot.interrupt : null;
  const finalPayload = isRecord(snapshot.final_payload) ? snapshot.final_payload : null;
  if (interrupt) {
    state.pending_interrupt = interrupt;
    applyPlanFields(state, interrupt);
  }
  if (finalPayload) {
    state.final_payload = finalPayload;
    applyPlanFields(state, finalPayload);
    applyFinalMeta(state, finalPayload);
  }
  const snapshotStatus = isRunStatus(snapshot.status) ? snapshot.status : null;
  if (snapshotStatus === "awaiting_approval" && interrupt) {
    state.status = "awaiting_approval";
  } else if (snapshotStatus && TERMINAL_RUN_STATUSES.includes(snapshotStatus)) {
    state.status = snapshotStatus;
    state.pending_interrupt = null;
    if (snapshotStatus === "failed") {
      state.error =
        typeof snapshot.error === "string" && snapshot.error
          ? snapshot.error
          : (state.error ?? "agent run failed");
    }
  }
}

/**
 * Apply one relayed trace event. Returns true when the checkpoint is worth
 * writing to the database right away (interrupt and error); everything else
 * is persisted when the stream finishes so we do not hammer the database per
 * trace frame.
 */
export function applyTraceEvent(state: RunStreamState, event: Record<string, unknown>): boolean {
  state.traceEvents.push(event);
  switch (event.type) {
    case "llm_call": {
      if (typeof event.model_used === "string") state.model_used = event.model_used;
      const promptTokens = numberOrNull(event.prompt_tokens);
      if (promptTokens !== null) state.prompt_tokens = promptTokens;
      const completionTokens = numberOrNull(event.completion_tokens);
      if (completionTokens !== null) state.completion_tokens = completionTokens;
      const cost = numberOrNull(event.estimated_cost_usd);
      if (cost !== null) state.estimated_cost_usd = cost;
      const ttft = numberOrNull(event.ttft_ms);
      if (ttft !== null) state.ttft_ms = ttft;
      const latency = numberOrNull(event.total_latency_ms);
      if (latency !== null) state.total_latency_ms = latency;
      return false;
    }
    case "interrupt": {
      const payload = isRecord(event.payload) ? event.payload : {};
      state.pending_interrupt = payload;
      state.status = "awaiting_approval";
      applyPlanFields(state, payload);
      return true;
    }
    case "final": {
      const finalPayload = isRecord(event.final_payload) ? event.final_payload : null;
      if (finalPayload) {
        state.final_payload = finalPayload;
        applyPlanFields(state, finalPayload);
        applyFinalMeta(state, finalPayload);
      }
      return false;
    }
    case "error": {
      if (typeof event.message === "string") state.error = event.message;
      return true;
    }
    default:
      return false;
  }
}

/** Fold the terminal `done` frame from the AI service into the accumulated state. */
export function applyDoneFrame(state: RunStreamState, done: Record<string, unknown>): void {
  const status = isRunStatus(done.status) ? done.status : "failed";
  state.status = status;
  state.error = typeof done.error === "string" && done.error ? done.error : null;

  if (isRecord(done.interrupt)) {
    state.pending_interrupt = done.interrupt;
    applyPlanFields(state, done.interrupt);
  }
  if (isRecord(done.final_payload)) {
    state.final_payload = done.final_payload;
    applyPlanFields(state, done.final_payload);
    applyFinalMeta(state, done.final_payload);
  }
  if (status !== "awaiting_approval" && status !== "running") {
    state.pending_interrupt = null;
  }
  if (status === "failed" && !state.error) {
    state.error = "agent run failed without an error message";
  }
}

export class RunService {
  private readonly activeDecisions = new Set<string>();

  constructor(
    private readonly deps: {
      config: GatewayConfig;
      db: Db;
      ai: AiServiceClient;
      now?: () => Date;
    },
  ) {}

  /**
   * Claim an awaiting run for one decision stream. The check stops two
   * operators in the same gateway process from resuming the same checkpoint at
   * once; rows settled before the claim still fail the status check in the
   * route. Multiple gateway replicas need a shared lock.
   */
  tryClaimDecision(runId: string): boolean {
    if (this.activeDecisions.has(runId)) return false;
    this.activeDecisions.add(runId);
    return true;
  }

  releaseDecision(runId: string): void {
    this.activeDecisions.delete(runId);
  }

  private get db(): Db {
    return this.deps.db;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  async createRun(
    workspaceId: string,
    user: { userId: string },
    input: CreateRunInput,
  ): Promise<AgentRun> {
    const workspace = await getWorkspaceById(this.db, workspaceId);
    if (!workspace) throw new HttpError(401, "unauthorized", "workspace no longer exists");
    await assertWithinBudget(this.db, workspace, this.now());
    const site: AiSite | null = await this.deps.ai.findSite(input.site_id);
    if (!site) throw new HttpError(404, "unknown_site", `unknown site: ${input.site_id}`);

    const id = randomUUID();
    const threadId = `thread-${id}`;
    const now = this.now().toISOString();
    try {
      await this.db.run(
        `INSERT INTO agent_runs
           (id, workspace_id, thread_id, site_id, trigger_event_id, status, trigger_reason,
            query, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          workspace.id,
          threadId,
          input.site_id,
          input.trigger_event_id ?? null,
          "running",
          input.trigger_reason ?? null,
          input.query ?? null,
          user.userId,
          now,
          now,
        ],
      );
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new HttpError(400, "invalid_trigger_event_id", "trigger_event_id does not exist");
      }
      throw error;
    }
    const run = await this.getRun(workspace.id, id);
    if (!run) throw new Error("agent run insert did not return a row");
    return run;
  }

  async getRun(workspaceId: string, id: string): Promise<AgentRun | null> {
    const row = await this.db.get(
      "SELECT * FROM agent_runs WHERE id = ? AND workspace_id = ?",
      [id, workspaceId],
    );
    return row ? mapRun(row) : null;
  }

  async getRunByThreadId(threadId: string): Promise<AgentRun | null> {
    const row = await this.db.get("SELECT * FROM agent_runs WHERE thread_id = ?", [threadId]);
    return row ? mapRun(row) : null;
  }

  async listRuns(
    workspaceId: string,
    filters: { status?: RunStatus; siteId?: string; limit: number; offset: number },
  ): Promise<{ runs: AgentRun[]; total: number }> {
    const clauses = ["workspace_id = ?"];
    const params: unknown[] = [workspaceId];
    if (filters.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    }
    if (filters.siteId) {
      clauses.push("site_id = ?");
      params.push(filters.siteId);
    }
    const where = clauses.join(" AND ");
    const countRow = await this.db.get(`SELECT COUNT(*) AS total FROM agent_runs WHERE ${where}`, params);
    const rows = await this.db.all(
      `SELECT * FROM agent_runs WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, filters.limit, filters.offset],
    );
    return { runs: rows.map(mapRun), total: toNumber(countRow?.total) };
  }

  async persistState(runId: string, state: RunStreamState): Promise<void> {
    const now = this.now().toISOString();
    const completedAt = TERMINAL_RUN_STATUSES.includes(state.status) ? now : null;
    await this.db.run(
      `UPDATE agent_runs
       SET status = ?, model_used = ?, prompt_tokens = ?, completion_tokens = ?,
           estimated_cost_usd = ?, ttft_ms = ?, total_latency_ms = ?, proposed_actions = ?,
           citations = ?, trace_events = ?, pending_interrupt = ?, final_payload = ?,
           summary = ?, severity = ?, error = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
      [
        state.status,
        state.model_used,
        state.prompt_tokens,
        state.completion_tokens,
        state.estimated_cost_usd,
        state.ttft_ms,
        state.total_latency_ms,
        JSON.stringify(state.proposed_actions),
        JSON.stringify(state.citations),
        JSON.stringify(state.traceEvents),
        state.pending_interrupt === null ? null : JSON.stringify(state.pending_interrupt),
        state.final_payload === null ? null : JSON.stringify(state.final_payload),
        state.summary,
        state.severity,
        state.error,
        now,
        completedAt,
        runId,
      ],
    );
  }

  async markFailed(run: AgentRun, message: string): Promise<void> {
    const state = createStreamState(run);
    state.status = "failed";
    state.error = message;
    state.pending_interrupt = null;
    await this.persistState(run.id, state);
  }

  agentPayload(run: AgentRun, workspaceSlug: string): Record<string, unknown> {
    return {
      run_id: run.id,
      thread_id: run.thread_id,
      workspace: workspaceSlug,
      site_id: run.site_id,
      trigger_event_id: run.trigger_event_id,
      trigger_reason: run.trigger_reason,
      query: run.query,
    };
  }
}
