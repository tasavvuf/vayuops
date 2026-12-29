import { Router, type Request, type Response as ExpressResponse } from "express";
import { z } from "zod";
import { authContext, requireRole } from "../auth/middleware.js";
import type { GatewayConfig } from "../config.js";
import type { Db } from "../db.js";
import { HttpError } from "../errors.js";
import { aiServiceError, type AiServiceClient } from "../services/ai-client.js";
import {
  DECISIONS,
  REASON_TAGS,
  buildEditedPayloadRecord,
  insertFeedback,
  type Decision,
  type ReasonTag,
} from "../services/feedback.js";
import {
  RUN_STATUSES,
  applyAgentSnapshot,
  applyDoneFrame,
  applyTraceEvent,
  createStreamState,
  publicRun,
  type AgentRun,
  type RunService,
  type RunStreamState,
} from "../services/runs.js";
import { SseSession, pumpSse, type PumpResult } from "../services/sse.js";
import type { DispatchFinalPayload, DispatchResult, WebhookService } from "../services/webhooks.js";
import { validate, validated } from "../validation.js";

const ACTION_TYPES = [
  "flag_route_delay",
  "create_incident_ticket",
  "dispatch_webhook_alert",
  "recheck_forecast",
  "request_weather_refresh",
] as const;
type ActionType = (typeof ACTION_TYPES)[number];

const ACTION_SIDE_EFFECTS: Record<ActionType, "read" | "mutating"> = {
  flag_route_delay: "mutating",
  create_incident_ticket: "mutating",
  dispatch_webhook_alert: "mutating",
  recheck_forecast: "read",
  request_weather_refresh: "read",
};

const SEVERITIES = ["low", "moderate", "high", "critical"] as const;

const idParams = z.strictObject({ id: z.uuid() });

const createRunBody = z.strictObject({
  site_id: z.string().trim().min(1).max(128),
  trigger_event_id: z.string().trim().min(1).max(128).nullable().optional(),
  trigger_reason: z.string().trim().min(1).max(500).nullable().optional(),
  query: z.string().trim().min(1).max(2000).nullable().optional(),
});
type CreateRunBody = z.infer<typeof createRunBody>;

const editedActionSchema = z.strictObject({
  action_type: z.enum(ACTION_TYPES),
  reason: z.string().trim().min(1).max(2000),
  parameters: z
    .record(z.string().trim().min(1).max(128), z.string().trim().min(1).max(2000))
    .default({}),
  side_effect: z.enum(["read", "mutating"]).optional(),
});

const editedPlanSchema = z
  .strictObject({
    summary: z.string().trim().min(1).max(4000).optional(),
    severity: z.enum(SEVERITIES).optional(),
    recommended_actions: z.array(editedActionSchema).max(8).optional(),
    citations: z.array(z.string().trim().min(1).max(128)).optional(),
    uncertainty_notes: z.array(z.string().trim().max(2000)).optional(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "edited_payload must change at least one field",
        path: [],
      });
    }
    value.recommended_actions?.forEach((action, index) => {
      const expected = ACTION_SIDE_EFFECTS[action.action_type];
      if (action.side_effect && action.side_effect !== expected) {
        ctx.addIssue({
          code: "custom",
          message: `${action.action_type} is a ${expected} action, not ${action.side_effect}`,
          path: ["recommended_actions", index, "side_effect"],
        });
      }
    });
  });
type EditedPlanInput = z.infer<typeof editedPlanSchema>;

const decisionBody = z
  .strictObject({
    decision: z.enum(DECISIONS),
    reason_tag: z.enum(REASON_TAGS),
    edited_payload: editedPlanSchema.nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.decision === "edit" && !value.edited_payload) {
      ctx.addIssue({
        code: "custom",
        message: "edited_payload is required when decision is edit",
        path: ["edited_payload"],
      });
    }
    if (value.decision !== "edit" && value.edited_payload) {
      ctx.addIssue({
        code: "custom",
        message: "edited_payload is only allowed when decision is edit",
        path: ["edited_payload"],
      });
    }
  });
type DecisionBody = z.infer<typeof decisionBody>;

const listQuery = z.strictObject({
  status: z.enum(RUN_STATUSES).optional(),
  site_id: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
type ListQuery = z.infer<typeof listQuery>;

interface ResumeContext {
  reviewerId: string;
  decision: Decision;
  reasonTag: ReasonTag;
  notes: string | null;
  editedPayload: EditedPlanInput | null;
}

function resumeRequestPayload(input: DecisionBody): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    decision: input.decision,
    reason_tag: input.reason_tag,
  };
  const notes = input.notes?.trim();
  if (notes) payload.notes = notes;
  if (input.decision === "edit" && input.edited_payload) {
    payload.edited_payload = input.edited_payload;
  }
  return payload;
}

async function readResponseBody(upstream: Response): Promise<unknown> {
  const text = await upstream.text().catch(() => "");
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function createRunsRouter(deps: {
  config: GatewayConfig;
  db: Db;
  ai: AiServiceClient;
  runs: RunService;
  webhooks: WebhookService;
}): Router {
  const { config, db, ai, runs, webhooks } = deps;
  const router = Router();

  async function safePersist(runId: string, state: RunStreamState): Promise<void> {
    try {
      await runs.persistState(runId, state);
    } catch (error) {
      console.error("[gateway] failed to persist agent run state", error);
    }
  }

  /** Record feedback for a resumed decision and dispatch webhooks for approved plans. */
  async function settleRun(input: {
    run: AgentRun;
    state: RunStreamState;
    workspaceSlug: string;
    resume?: ResumeContext;
  }): Promise<DispatchResult[]> {
    const { run, state, workspaceSlug, resume } = input;
    const finalPayload = state.final_payload;

    if (resume && finalPayload && state.status !== "failed") {
      let editedPayloadRecord: Record<string, unknown> | null = null;
      if (resume.decision === "edit" && resume.editedPayload) {
        editedPayloadRecord = buildEditedPayloadRecord({
          interrupt: run.pending_interrupt,
          finalPayload,
          edited: resume.editedPayload as Record<string, unknown>,
        }) as unknown as Record<string, unknown>;
      }
      try {
        await insertFeedback(db, {
          runId: run.id,
          reviewerId: resume.reviewerId,
          decision: resume.decision,
          reasonTag: resume.reasonTag,
          editedPayload: editedPayloadRecord,
          notes: resume.notes,
        });
      } catch (error) {
        console.error("[gateway] failed to record operator feedback", error);
      }
    }

    const dispatchable =
      state.status === "approved" || state.status === "edited" || state.status === "completed";
    if (!finalPayload || !dispatchable) return [];
    try {
      return await webhooks.dispatchForRun({
        run: {
          id: run.id,
          thread_id: run.thread_id,
          workspace_id: run.workspace_id,
          site_id: run.site_id,
        },
        finalPayload: finalPayload as DispatchFinalPayload,
        workspaceSlug,
      });
    } catch (error) {
      console.error("[gateway] webhook dispatch failed", error);
      return [];
    }
  }

  /**
   * Client disconnected before the done frame. Ask the AI service where the
   * checkpoint stands, then save that: an interrupted run stays available for
   * an operator, and a finished run still gets its feedback and webhooks.
   */
  async function handleDisconnect(input: {
    run: AgentRun;
    state: RunStreamState;
    workspaceSlug: string;
    resume?: ResumeContext;
  }): Promise<void> {
    const { run, state, workspaceSlug, resume } = input;
    try {
      const snapshot = await ai.getAgentRun(run.thread_id, AbortSignal.timeout(3_000));
      if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
        applyAgentSnapshot(state, snapshot as Record<string, unknown>);
      }
    } catch {
      // Reconciliation is best effort; keep what the stream already gave us.
    }
    if (state.status === "awaiting_approval") {
      // Interrupted runs survive a disconnect so an operator can decide later.
    } else if (state.status === "running") {
      state.status = "failed";
      state.error = state.error ?? "client disconnected before the run finished";
    } else if (state.status === "failed" && !state.error) {
      state.error = "agent run failed";
    }
    await safePersist(run.id, state);
    const settled =
      state.status === "approved" ||
      state.status === "edited" ||
      state.status === "rejected" ||
      state.status === "completed";
    if (settled && state.final_payload) {
      await settleRun({ run, state, workspaceSlug, resume });
    }
  }

  async function executeStream(
    req: Request,
    res: ExpressResponse,
    params: {
      run: AgentRun;
      workspaceSlug: string;
      openUpstream: (signal: AbortSignal) => Promise<Response>;
      resume?: ResumeContext;
    },
  ): Promise<void> {
    const { run, workspaceSlug, openUpstream, resume } = params;
    const state = createStreamState(run);
    if (!resume) state.status = "running";

    // Open the upstream stream before committing to SSE headers so upstream
    // rejection (409 thread exists, 404 unknown site) is a normal JSON error.
    const pre = new AbortController();
    const onPreClose = (): void => pre.abort();
    res.on("close", onPreClose);

    let upstream: Response;
    try {
      upstream = await openUpstream(pre.signal);
    } catch (error) {
      res.off("close", onPreClose);
      if (pre.signal.aborted || res.destroyed) {
        await handleDisconnect({ run, state, workspaceSlug, resume });
        return;
      }
      const message = error instanceof Error ? error.message : "ai-service request failed";
      state.status = "failed";
      state.error = message;
      state.pending_interrupt = null;
      await safePersist(run.id, state);
      throw error;
    }
    res.off("close", onPreClose);

    if (!upstream.ok) {
      const body = await readResponseBody(upstream);
      const aiError = aiServiceError(upstream.status, body);
      if (!resume || upstream.status === 404 || upstream.status === 409) {
        state.status = "failed";
        state.error = aiError.message;
        state.pending_interrupt = null;
        await safePersist(run.id, state);
      }
      throw aiError;
    }

    if (res.destroyed || res.writableEnded) {
      await handleDisconnect({ run, state, workspaceSlug, resume });
      return;
    }

    const session = new SseSession(req, res, config.sseHeartbeatMs);
    if (session.aborted) {
      await handleDisconnect({ run, state, workspaceSlug, resume });
      return;
    }

    let pump: PumpResult | null = null;
    let streamFailure: unknown = null;
    try {
      pump = await pumpSse(upstream, session, async (eventName, payload) => {
        if (eventName !== "trace") return;
        const persistNow = applyTraceEvent(state, payload);
        if (persistNow) await safePersist(run.id, state);
      });
    } catch (error) {
      streamFailure = error;
    }

    if (session.aborted) {
      await handleDisconnect({ run, state, workspaceSlug, resume });
      return;
    }

    const base = { run_id: run.id, thread_id: run.thread_id };

    if (!pump) {
      const message =
        streamFailure instanceof Error ? streamFailure.message : "ai-service stream failed";
      state.status = "failed";
      state.error = message;
      state.pending_interrupt = null;
      await safePersist(run.id, state);
      session.send("done", {
        ...base,
        status: "failed",
        kind: "failed",
        interrupt: null,
        final_payload: null,
        error: message,
        deliveries: [],
      });
      session.finish();
      return;
    }

    if (!pump.sawDone || !pump.done) {
      if (state.status === "awaiting_approval" && state.pending_interrupt) {
        await safePersist(run.id, state);
        session.send("done", {
          ...base,
          status: "awaiting_approval",
          kind: "interrupted",
          interrupt: state.pending_interrupt,
          final_payload: state.final_payload,
          error: null,
          deliveries: [],
        });
      } else {
        const message = state.error ?? "ai-service stream ended without a done frame";
        state.status = "failed";
        state.error = message;
        state.pending_interrupt = null;
        await safePersist(run.id, state);
        session.send("done", {
          ...base,
          status: "failed",
          kind: "failed",
          interrupt: null,
          final_payload: null,
          error: message,
          deliveries: [],
        });
      }
      session.finish();
      return;
    }

    const done = pump.done;
    applyDoneFrame(state, done);
    await safePersist(run.id, state);
    const deliveries = await settleRun({ run, state, workspaceSlug, resume });
    session.send("done", {
      ...base,
      ...done,
      status: state.status,
      interrupt: state.status === "awaiting_approval" ? state.pending_interrupt : null,
      final_payload: state.final_payload,
      error: state.error,
      deliveries,
    });
    session.finish();
  }

  router.post(
    "/runs",
    requireRole("operator"),
    validate({ body: createRunBody }),
    async (req, res) => {
      const auth = authContext(req);
      const body = validated<CreateRunBody>(req).body;
      const run = await runs.createRun(auth.workspaceId, { userId: auth.userId }, body);
      await executeStream(req, res, {
        run,
        workspaceSlug: auth.workspaceSlug,
        openUpstream: (signal) =>
          ai.openAgentRunStream(runs.agentPayload(run, auth.workspaceSlug), signal),
      });
    },
  );

  router.get("/runs", validate({ query: listQuery }), async (req, res) => {
    const auth = authContext(req);
    const query = validated<undefined, ListQuery>(req).query;
    const { runs: rows, total } = await runs.listRuns(auth.workspaceId, {
      status: query.status,
      siteId: query.site_id,
      limit: query.limit,
      offset: query.offset,
    });
    res.json({
      runs: rows.map((run) => publicRun(run, { includeTrace: false, includeFinalPayload: false })),
      total,
      limit: query.limit,
      offset: query.offset,
    });
  });

  router.get(
    "/runs/:id",
    validate({ params: idParams }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const run = await runs.getRun(auth.workspaceId, id);
      if (!run) throw new HttpError(404, "run_not_found", "agent run not found");
      res.json(publicRun(run));
    },
  );

  router.get(
    "/runs/:id/deliveries",
    validate({ params: idParams }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const run = await runs.getRun(auth.workspaceId, id);
      if (!run) throw new HttpError(404, "run_not_found", "agent run not found");
      res.json({ deliveries: await webhooks.listDeliveriesForRun(run.id) });
    },
  );

  router.post(
    "/runs/:id/decision",
    requireRole("operator"),
    validate({ params: idParams, body: decisionBody }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const body = validated<DecisionBody>(req).body;
      const run = await runs.getRun(auth.workspaceId, id);
      if (!run) throw new HttpError(404, "run_not_found", "agent run not found");
      if (run.status !== "awaiting_approval" || !run.pending_interrupt) {
        throw new HttpError(
          409,
          "run_not_awaiting_approval",
          `run is ${run.status}, not awaiting_approval`,
        );
      }
      if (!runs.tryClaimDecision(run.id)) {
        throw new HttpError(
          409,
          "decision_in_progress",
          "another decision is already being processed for this run",
        );
      }
      try {
        const notes = body.notes?.trim() || null;
        const editedPayload = body.decision === "edit" ? (body.edited_payload ?? null) : null;
        const resume: ResumeContext = {
          reviewerId: auth.userId,
          decision: body.decision,
          reasonTag: body.reason_tag,
          notes,
          editedPayload,
        };
        const payload = resumeRequestPayload(body);
        await executeStream(req, res, {
          run,
          workspaceSlug: auth.workspaceSlug,
          resume,
          openUpstream: (signal) => ai.resumeAgentRun(run.thread_id, payload, signal),
        });
      } finally {
        runs.releaseDecision(run.id);
      }
    },
  );

  return router;
}
