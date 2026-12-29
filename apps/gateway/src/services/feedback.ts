import { randomUUID } from "node:crypto";
import { parseJson, toIso, toNumber, type Db } from "../db.js";

export const DECISIONS = ["approve", "edit", "reject"] as const;
export type Decision = (typeof DECISIONS)[number];

export const REASON_TAGS = [
  "bad_retrieval",
  "wrong_severity",
  "unsafe_action",
  "hallucinated_sop",
  "good",
] as const;
export type ReasonTag = (typeof REASON_TAGS)[number];

export interface PlanDiff {
  added: string[];
  removed: string[];
  changed: Record<string, { from: unknown; to: unknown }>;
}

export interface EditedPayloadRecord {
  edited: Record<string, unknown>;
  diff: PlanDiff;
}

export interface FeedbackRow {
  id: string;
  agent_run_id: string;
  reviewer_id: string | null;
  decision: Decision;
  reason_tag: ReasonTag;
  edited_payload: Record<string, unknown> | null;
  notes: string | null;
  exported_to_eval: boolean;
  created_at: string;
}

interface PlanView {
  summary: string | null;
  severity: string | null;
  confidence: number | null;
  actions: string[];
  citations: string[];
  notes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function actionLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item) {
      labels.push(item);
    } else if (isRecord(item) && typeof item.action_type === "string" && item.action_type) {
      labels.push(item.action_type);
    }
  }
  return labels;
}

function citationLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item) {
      labels.push(item);
    } else if (isRecord(item)) {
      const id = item.chunk_id ?? item.id;
      if (typeof id === "string" && id) labels.push(id);
    }
  }
  return labels;
}

function noteLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/**
 * Terminal runs clear `pending_interrupt`, so exports fall back to the last
 * interrupt trace event to recover the draft the operator actually reviewed.
 */
export function draftFromTraceEvents(events: unknown[]): Record<string, unknown> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (isRecord(event) && event.type === "interrupt" && isRecord(event.payload)) {
      return event.payload;
    }
  }
  return null;
}

/** The proposed plan as seen by the operator in the approval interrupt. */
export function planFromInterrupt(interrupt: Record<string, unknown> | null): PlanView {
  const source = interrupt ?? {};
  return {
    summary: stringOrNull(source.summary),
    severity: stringOrNull(source.severity),
    confidence: numberOrNull(source.confidence),
    actions: actionLabels(source.proposed_actions),
    citations: citationLabels(source.citations),
    notes: noteLabels(source.uncertainty_notes),
  };
}

/** The plan the agent actually finalized after the operator decision. */
export function planFromFinalPayload(payload: Record<string, unknown> | null): PlanView {
  const source = payload ?? {};
  const actions = Array.isArray(source.approved_actions)
    ? actionLabels(source.approved_actions)
    : actionLabels(source.proposed_actions);
  return {
    summary: stringOrNull(source.summary),
    severity: stringOrNull(source.severity),
    confidence: numberOrNull(source.confidence),
    actions,
    citations: citationLabels(source.citations),
    notes: noteLabels(source.uncertainty_notes),
  };
}

function multisetDiff(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const remaining = new Map<string, number>();
  for (const item of before) remaining.set(item, (remaining.get(item) ?? 0) + 1);
  const added: string[] = [];
  for (const item of after) {
    const count = remaining.get(item) ?? 0;
    if (count > 0) remaining.set(item, count - 1);
    else added.push(item);
  }
  const removed: string[] = [];
  for (const [item, count] of remaining) {
    for (let index = 0; index < count; index += 1) removed.push(item);
  }
  return { added, removed };
}

function prefixed(prefix: string, items: string[]): string[] {
  return items.map((item) => `${prefix}:${item}`);
}

/**
 * Human-readable diff between the interrupted draft and the finalized plan.
 * List fields are reported as added/removed entries keyed by field name;
 * scalar fields live under `changed` as `{from, to}`.
 */
export function diffPlans(before: PlanView, after: PlanView): PlanDiff {
  const added: string[] = [];
  const removed: string[] = [];

  const scalarChanges = (["summary", "severity", "confidence"] as const).filter(
    (key) => before[key] !== after[key],
  );
  const actions = multisetDiff(before.actions, after.actions);
  const citations = multisetDiff(before.citations, after.citations);
  const notes = multisetDiff(before.notes, after.notes);

  added.push(...prefixed("actions", actions.added));
  removed.push(...prefixed("actions", actions.removed));
  added.push(...prefixed("citations", citations.added));
  removed.push(...prefixed("citations", citations.removed));
  added.push(...prefixed("uncertainty_notes", notes.added));
  removed.push(...prefixed("uncertainty_notes", notes.removed));

  const changed: PlanDiff["changed"] = {};
  for (const key of scalarChanges) {
    changed[key] = { from: before[key], to: after[key] };
  }
  return { added, removed, changed };
}

export function buildEditedPayloadRecord(input: {
  interrupt: Record<string, unknown> | null;
  finalPayload: Record<string, unknown> | null;
  edited: Record<string, unknown>;
}): EditedPayloadRecord {
  return {
    edited: input.edited,
    diff: diffPlans(planFromInterrupt(input.interrupt), planFromFinalPayload(input.finalPayload)),
  };
}

function mapFeedback(row: Record<string, unknown>): FeedbackRow {
  return {
    id: String(row.id),
    agent_run_id: String(row.agent_run_id),
    reviewer_id: row.reviewer_id === null || row.reviewer_id === undefined ? null : String(row.reviewer_id),
    decision: String(row.decision) as Decision,
    reason_tag: String(row.reason_tag) as ReasonTag,
    edited_payload: parseJson<Record<string, unknown> | null>(row.edited_payload, null),
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
    exported_to_eval:
      toNumber(row.exported_to_eval, 0) === 1 || row.exported_to_eval === true,
    created_at: toIso(row.created_at) ?? "",
  };
}

export interface InsertFeedbackInput {
  runId: string;
  reviewerId: string;
  decision: Decision;
  reasonTag: ReasonTag;
  editedPayload?: Record<string, unknown> | null;
  notes?: string | null;
  now?: Date;
}

export async function insertFeedback(db: Db, input: InsertFeedbackInput): Promise<FeedbackRow> {
  const id = randomUUID();
  const now = (input.now ?? new Date()).toISOString();
  await db.run(
    `INSERT INTO operator_feedback
       (id, agent_run_id, reviewer_id, decision, reason_tag, edited_payload, notes,
        exported_to_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.runId,
      input.reviewerId,
      input.decision,
      input.reasonTag,
      input.editedPayload ? JSON.stringify(input.editedPayload) : null,
      input.notes ?? null,
      false,
      now,
    ],
  );
  const row = await db.get("SELECT * FROM operator_feedback WHERE id = ?", [id]);
  if (!row) throw new Error("operator feedback insert did not return a row");
  return mapFeedback(row);
}

export interface ExportFeedbackRow extends FeedbackRow {
  workspace_id: string;
  thread_id: string;
  site_id: string | null;
  severity: string | null;
  summary: string | null;
  query: string | null;
  model_used: string | null;
  run_status: string;
  pending_interrupt: Record<string, unknown> | null;
  final_payload: Record<string, unknown> | null;
}

/** Unexported feedback rows for a workspace, joined with the run they review. */
export async function listFeedbackForExport(
  db: Db,
  workspaceId: string,
  limit = 500,
): Promise<ExportFeedbackRow[]> {
  const rows = await db.all(
    `SELECT f.*, r.workspace_id, r.thread_id, r.site_id, r.severity, r.summary, r.query,
            r.model_used, r.status AS run_status, r.pending_interrupt, r.final_payload,
            r.trace_events
     FROM operator_feedback f
     JOIN agent_runs r ON r.id = f.agent_run_id
     WHERE r.workspace_id = ? AND f.exported_to_eval = ?
     ORDER BY f.created_at ASC
     LIMIT ?`,
    [workspaceId, false, limit],
  );
  return rows.map((row) => {
    const storedInterrupt = parseJson<Record<string, unknown> | null>(row.pending_interrupt, null);
    const traceEvents = parseJson<unknown[]>(row.trace_events, []);
    return {
      ...mapFeedback(row),
      workspace_id: String(row.workspace_id),
      thread_id: String(row.thread_id),
      site_id: row.site_id === null || row.site_id === undefined ? null : String(row.site_id),
      severity: row.severity === null || row.severity === undefined ? null : String(row.severity),
      summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
      query: row.query === null || row.query === undefined ? null : String(row.query),
      model_used:
        row.model_used === null || row.model_used === undefined ? null : String(row.model_used),
      run_status: String(row.run_status),
      pending_interrupt: storedInterrupt ?? draftFromTraceEvents(traceEvents),
      final_payload: parseJson<Record<string, unknown> | null>(row.final_payload, null),
    };
  });
}

export async function markFeedbackExported(db: Db, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(", ");
  return db.run(
    `UPDATE operator_feedback SET exported_to_eval = ? WHERE id IN (${placeholders})`,
    [true, ...ids],
  );
}
