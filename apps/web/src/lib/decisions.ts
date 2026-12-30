import { editedPlanSchema, issuesFrom } from "./schemas";
import type {
  AgentCitation,
  AgentRunStatus,
  ApprovalDecisionRequest,
  EditedPlanPayload,
  FeedbackReasonTag,
  MockReceiverEvent,
  ProposedAction,
  WebhookDeliveryResult,
} from "./types";

/** Pure helpers for the approval queue: JSON edit validation, diffs, receipts. */

export const RUN_STATUS_LABELS: Record<AgentRunStatus, string> = {
  running: "Running",
  awaiting_approval: "Awaiting approval",
  approved: "Approved",
  edited: "Edited",
  rejected: "Rejected",
  completed: "Completed",
  failed: "Failed",
};

export type RunStatusTone = "warning" | "nominal" | "critical" | "muted";

export function runStatusTone(status: AgentRunStatus): RunStatusTone {
  switch (status) {
    case "awaiting_approval":
    case "running":
      return "warning";
    case "approved":
    case "edited":
    case "completed":
      return "nominal";
    case "rejected":
    case "failed":
      return "critical";
    default:
      return "muted";
  }
}

const PLAN_FIELDS: ReadonlyArray<keyof EditedPlanPayload> = [
  "summary",
  "severity",
  "confidence",
  "recommended_actions",
  "citations",
  "uncertainty_notes",
];

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, stableValue(record[key])]),
    );
  }
  return value;
}

/** Deterministic JSON with sorted object keys so diffs ignore key order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

/** Top-level plan fields that differ from the original draft. */
export function diffEditedPlan(
  original: EditedPlanPayload,
  edited: EditedPlanPayload,
): Array<keyof EditedPlanPayload> {
  const changed: Array<keyof EditedPlanPayload> = [];
  for (const field of PLAN_FIELDS) {
    if (edited[field] === undefined) continue;
    if (canonicalJson(edited[field]) !== canonicalJson(original[field] ?? null)) {
      changed.push(field);
    }
  }
  return changed;
}

export type EditedPlanResult =
  | { ok: true; payload: EditedPlanPayload; changedFields: Array<keyof EditedPlanPayload> }
  | { ok: false; issues: Array<{ path: string; message: string }> };

/**
 * Parse and validate the JSON editor document against the same schema the
 * gateway enforces, and refuse a document that changes nothing.
 */
export function parseEditedPlanJson(
  text: string,
  original: EditedPlanPayload,
): EditedPlanResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          path: "json",
          message: error instanceof Error ? `Invalid JSON: ${error.message}` : "Invalid JSON",
        },
      ],
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      issues: [{ path: "json", message: "The edited plan must be a JSON object." }],
    };
  }

  const result = editedPlanSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: issuesFrom(result.error) };
  }

  const normalized: EditedPlanPayload = result.data;
  const changedFields = diffEditedPlan(original, normalized);
  if (changedFields.length === 0) {
    return {
      ok: false,
      issues: [
        {
          path: "(plan)",
          message: "Change at least one field before sending an edit.",
        },
      ],
    };
  }

  return { ok: true, payload: normalized, changedFields };
}

/** Build the decision request sent to `POST /api/runs/:id/decision`. */
export function buildDecisionRequest(input: {
  decision: ApprovalDecisionRequest["decision"];
  reasonTag: FeedbackReasonTag;
  notes?: string | null;
  edited?: EditedPlanPayload | null;
}): ApprovalDecisionRequest {
  const body: ApprovalDecisionRequest = {
    decision: input.decision,
    reason_tag: input.reasonTag,
  };
  const notes = input.notes?.trim();
  if (notes) body.notes = notes;
  if (input.decision === "edit" && input.edited) body.edited_payload = input.edited;
  return body;
}

/** Parameter key/value pairs for an action card. */
export function actionParameterEntries(
  action: Pick<ProposedAction, "parameters">,
): Array<[string, string]> {
  return Object.entries(action.parameters ?? {});
}

export function mutatingActions<T extends Pick<ProposedAction, "side_effect">>(
  actions: readonly T[],
): T[] {
  return actions.filter((action) => action.side_effect === "mutating");
}

export interface CitationSummary {
  verified: number;
  flagged: number;
  withFlags: AgentCitation[];
}

export function summarizeCitations(citations: readonly AgentCitation[]): CitationSummary {
  const withFlags = citations.filter(
    (citation) =>
      citation.source_verified === false || (citation.injection_flags?.length ?? 0) > 0,
  );
  return {
    verified: citations.length - withFlags.length,
    flagged: withFlags.length,
    withFlags,
  };
}

/** Mock receiver events that correspond to this run or its delivery keys. */
export function mockEventsForRun(
  events: readonly MockReceiverEvent[],
  runId: string | null,
  deliveries: readonly Pick<WebhookDeliveryResult, "idempotency_key">[],
): MockReceiverEvent[] {
  if (!runId) return [];
  const keys = new Set(deliveries.map((delivery) => delivery.idempotency_key));
  return events.filter((event) => {
    if (event.idempotency_key && keys.has(event.idempotency_key)) return true;
    const body = event.body;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      return (body as Record<string, unknown>).run_id === runId;
    }
    return false;
  });
}
