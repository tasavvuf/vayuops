import { z } from "zod";
import type {
  ActionType,
  AgentInterruptPayload,
  EditedPlanPayload,
  FeedbackDecision,
  FeedbackReasonTag,
  RetrievalMode,
  Severity,
} from "./types";

/** Client-side mirrors of the gateway's Zod validators. Keep both in sync. */

export const ACTION_TYPES: readonly ActionType[] = [
  "flag_route_delay",
  "create_incident_ticket",
  "dispatch_webhook_alert",
  "recheck_forecast",
  "request_weather_refresh",
] as const;

export const ACTION_SIDE_EFFECTS: Record<ActionType, "read" | "mutating"> = {
  flag_route_delay: "mutating",
  create_incident_ticket: "mutating",
  dispatch_webhook_alert: "mutating",
  recheck_forecast: "read",
  request_weather_refresh: "read",
};

export const ACTION_LABELS: Record<ActionType, string> = {
  flag_route_delay: "Flag route delay",
  create_incident_ticket: "Create incident ticket",
  dispatch_webhook_alert: "Dispatch webhook alert",
  recheck_forecast: "Recheck forecast",
  request_weather_refresh: "Request weather refresh",
};

export const ACTION_DESCRIPTIONS: Record<ActionType, string> = {
  flag_route_delay: "Marks affected routes as delayed in downstream planning. Mutating.",
  create_incident_ticket: "Opens an incident ticket for the operations desk. Mutating.",
  dispatch_webhook_alert: "Sends a signed alert to the registered webhook endpoint. Mutating.",
  recheck_forecast: "Re-reads stored forecasts for the site. Read-only.",
  request_weather_refresh: "Fetches fresh forecast hours before deciding. Read-only.",
};

export const SEVERITIES: readonly Severity[] = ["low", "moderate", "high", "critical"] as const;

export const DECISIONS: readonly FeedbackDecision[] = ["approve", "edit", "reject"] as const;

export const REASON_TAGS: readonly FeedbackReasonTag[] = [
  "good",
  "bad_retrieval",
  "wrong_severity",
  "unsafe_action",
  "hallucinated_sop",
] as const;

export const REASON_LABELS: Record<FeedbackReasonTag, string> = {
  good: "Good draft",
  bad_retrieval: "Bad retrieval",
  wrong_severity: "Wrong severity",
  hallucinated_sop: "Hallucinated SOP",
  unsafe_action: "Unsafe action",
};

export const RETRIEVAL_MODES: readonly RetrievalMode[] = ["hybrid", "dense", "lexical"] as const;

export const MAX_UPLOAD_MB = 12;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

export const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }, "must be an http or https URL");

export const loginSchema = z.object({
  email: z.string().trim().max(320).pipe(z.email("enter a valid email address")),
  password: z.string().min(1, "password is required").max(200),
});

export const createRunSchema = z.object({
  site_id: z.string().trim().min(1, "pick a site").max(128),
  trigger_event_id: z.string().trim().min(1).max(128).nullable().optional(),
  trigger_reason: z.string().trim().min(1).max(500).nullable().optional(),
  query: z.string().trim().min(1).max(2000).nullable().optional(),
});

export const editedActionSchema = z.strictObject({
  action_type: z.enum(ACTION_TYPES as [ActionType, ...ActionType[]]),
  reason: z.string().trim().min(1, "reason is required").max(2000),
  parameters: z
    .record(
      z.string().trim().min(1).max(128),
      z.string().trim().min(1).max(2000),
    )
    .default({}),
  side_effect: z.enum(["read", "mutating"]).optional(),
});

export const editedPlanSchema = z
  .strictObject({
    summary: z.string().trim().min(1, "summary cannot be empty").max(4000).optional(),
    severity: z.enum(SEVERITIES as [Severity, ...Severity[]]).optional(),
    recommended_actions: z
      .array(editedActionSchema)
      .max(8, "at most 8 actions")
      .optional(),
    citations: z.array(z.string().trim().min(1).max(128)).optional(),
    uncertainty_notes: z.array(z.string().trim().max(2000)).optional(),
    confidence: z.number().min(0, "confidence is 0 to 1").max(1, "confidence is 0 to 1").optional(),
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

export const decisionSchema = z
  .strictObject({
    decision: z.enum(DECISIONS as [FeedbackDecision, ...FeedbackDecision[]]),
    reason_tag: z.enum(REASON_TAGS as [FeedbackReasonTag, ...FeedbackReasonTag[]]),
    edited_payload: editedPlanSchema.nullable().optional(),
    notes: z.string().max(2000, "notes are limited to 2000 characters").nullable().optional(),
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
    if (value.notes && value.notes.length > 2000) {
      ctx.addIssue({
        code: "custom",
        message: "notes are limited to 2000 characters",
        path: ["notes"],
      });
    }
  });

export const sopSearchSchema = z.object({
  query: z.string().trim().min(1, "enter a query").max(2000),
  mode: z.enum(["dense", "lexical", "hybrid"]).default("hybrid"),
  limit: z.number().int().min(1).max(20).default(8),
  use_reranker: z.boolean().default(false),
});

export const createSiteSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(120),
  site_type: z.string().trim().min(1, "site type is required").max(60),
  lat: z.number().min(-90, "latitude is -90 to 90").max(90, "latitude is -90 to 90"),
  lon: z.number().min(-180, "longitude is -180 to 180").max(180, "longitude is -180 to 180"),
  risk_thresholds: z
    .record(
      z.string().trim().min(1).max(64),
      z.number().min(0, "thresholds cannot be negative").max(1_000_000),
    )
    .refine((value) => Object.keys(value).length <= 32, "at most 32 thresholds")
    .optional(),
  webhook_url: httpUrl.nullable().optional(),
});

export const createEndpointSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(120),
  url: httpUrl,
  secret: z
    .string()
    .min(16, "secret needs at least 16 characters")
    .max(200, "secret is limited to 200 characters")
    .refine((value) => !/[\r\n]/.test(value), "secret cannot contain line breaks"),
  site_id: z.string().trim().min(1).max(128).nullable().optional(),
});

/** Human-readable list of Zod issues with dotted paths for inline error lists. */
export function issuesFrom(error: z.ZodError, root = ""): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => {
    const joined = issue.path.map(String).join(".");
    const path = [root, joined].filter(Boolean).join(".");
    return { path: path || "(root)", message: issue.message };
  });
}

/** First issue per field name, for compact inline errors under inputs. */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

/** Editable subset of the draft plan, used as the starting document in the JSON editor. */
export function editablePlanFromInterrupt(interrupt: AgentInterruptPayload): EditedPlanPayload {
  return {
    summary: interrupt.summary,
    severity: interrupt.severity,
    confidence: interrupt.confidence,
    recommended_actions: interrupt.proposed_actions.map((action) => ({
      action_type: action.action_type,
      reason: action.reason,
      parameters: { ...action.parameters },
    })),
    citations: interrupt.citations.map((citation) => citation.chunk_id),
    uncertainty_notes: [...interrupt.uncertainty_notes],
  };
}
