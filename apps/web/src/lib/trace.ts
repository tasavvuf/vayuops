import type { AgentTraceEvent } from "./types";
import { formatMs, formatScore, formatTokens, formatUsd } from "./format";

/**
 * Turns raw agent trace events into short, readable rows.
 *
 * The AI service emits a handful of event types (`node_start`, `node_end`,
 * `tool_call`, `retrieval`, `llm_call`, `citation_filter`, `action_guard`,
 * `interrupt`, `approval`, `final`, `error`) with free-form payload fields.
 * Nothing here assumes a payload field exists; missing values are skipped.
 */

export type TraceTone = "neutral" | "nominal" | "warning" | "critical";

export interface TraceDetailRow {
  label: string;
  value: string;
}

export interface TraceView {
  seq: number;
  type: string;
  typeLabel: string;
  title: string;
  summary: string | null;
  tone: TraceTone;
  durationMs: number | null;
  details: TraceDetailRow[];
  raw: AgentTraceEvent;
}

export const NODE_LABELS: Record<string, string> = {
  gather_context: "Gather context",
  score_risk: "Score risk",
  retrieve_sops: "Retrieve SOPs",
  draft_action_plan: "Draft action plan",
  human_approval_gate: "Human approval gate",
  finalize_execution: "Finalize execution",
};

export const TRACE_TYPE_LABELS: Record<string, string> = {
  node_start: "Node",
  node_end: "Node done",
  tool_call: "Tool",
  retrieval: "Retrieval",
  llm_call: "LLM",
  llm_retry: "LLM retry",
  llm_fallback: "LLM fallback",
  citation_filter: "Citations",
  action_guard: "Guard",
  interrupt: "Approval gate",
  approval: "Decision",
  final: "Final",
  error: "Error",
};

function humanize(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ").trim();
  if (!spaced) return value;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function pushRow(rows: TraceDetailRow[], label: string, value: string | null): void {
  if (value !== null && value !== "") rows.push({ label, value });
}

function pushNum(rows: TraceDetailRow[], label: string, value: unknown, suffix = ""): void {
  const parsed = num(value);
  if (parsed !== null) rows.push({ label, value: `${parsed}${suffix}` });
}

function pushList(rows: TraceDetailRow[], label: string, value: unknown): void {
  if (!Array.isArray(value) || value.length === 0) return;
  const joined = value
    .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
    .join(", ");
  rows.push({ label, value: joined });
}

function nodeTitle(event: AgentTraceEvent): string {
  const node = text(event.node);
  if (!node) return "Node";
  return NODE_LABELS[node] ?? humanize(node);
}

function commonDetails(event: AgentTraceEvent): TraceDetailRow[] {
  const rows: TraceDetailRow[] = [];
  pushRow(rows, "Event", event.type);
  pushNum(rows, "Seq", event.seq);
  pushRow(rows, "Node", text(event.node));
  pushRow(rows, "Run", text(event.run_id));
  pushRow(rows, "Time", text(event.timestamp));
  return rows;
}

export function describeTraceEvent(event: AgentTraceEvent): TraceView {
  const details = commonDetails(event);
  const durationMs = num(event.latency_ms) ?? num(event.total_latency_ms);
  const base = {
    seq: event.seq,
    type: event.type,
    typeLabel: TRACE_TYPE_LABELS[event.type] ?? humanize(event.type),
    durationMs,
    details,
    raw: event,
  };

  switch (event.type) {
    case "node_start":
      return { ...base, title: nodeTitle(event), summary: "Started", tone: "neutral" };

    case "node_end": {
      const parts: string[] = [];
      const latency = num(event.latency_ms);
      if (latency !== null) parts.push(formatMs(latency));
      if (event.node === "gather_context") {
        const snapshots = num(event.snapshot_count);
        const hazards = num(event.hazard_count);
        if (snapshots !== null) parts.push(`${snapshots} snapshots`);
        if (hazards !== null) parts.push(`${hazards} hazards`);
        pushRow(details, "Site", text(event.site_name));
        pushNum(details, "Snapshots", event.snapshot_count);
        pushNum(details, "Nearby hazards", event.hazard_count);
      } else if (event.node === "score_risk") {
        const riskClass = num(event.risk_class);
        const score = num(event.pytorch_score);
        if (score !== null) parts.push(`model ${formatScore(score)}`);
        if (riskClass !== null) parts.push(`class ${riskClass}`);
        pushNum(details, "PyTorch score", event.pytorch_score);
        pushNum(details, "Rule baseline", event.rule_baseline_score);
        pushNum(details, "Risk class", event.risk_class);
        pushRow(details, "Model version", text(event.model_version));
      } else if (event.node === "retrieve_sops") {
        const citations = num(event.citation_count) ?? num(event.candidate_count);
        if (citations !== null) parts.push(`${citations} citations`);
        if (bool(event.insufficient_sop_evidence)) parts.push("insufficient evidence");
        pushNum(details, "Citations", citations);
        pushNum(details, "Best dense score", event.best_dense_score);
        pushRow(details, "Insufficient", String(bool(event.insufficient_sop_evidence) ?? false));
      } else if (event.node === "draft_action_plan") {
        const actions = num(event.action_count);
        const mutating = num(event.mutating_action_count);
        if (actions !== null) parts.push(`${actions} actions`);
        if (mutating !== null) parts.push(`${mutating} mutating`);
        pushRow(details, "Severity", text(event.severity));
        pushNum(details, "Actions", event.action_count);
        pushNum(details, "Mutating actions", event.mutating_action_count);
        pushNum(details, "Withheld mutating", event.withheld_mutating_action_count);
        pushNum(details, "Citations", event.citation_count);
        pushRow(details, "Requires approval", String(bool(event.requires_human_approval) ?? false));
      } else if (event.node === "human_approval_gate") {
        const decision = text(event.decision);
        if (decision) parts.push(humanize(decision));
        pushRow(details, "Decision", decision);
      } else if (event.node === "finalize_execution") {
        const disposition = text(event.disposition);
        if (disposition) parts.push(humanize(disposition));
        pushNum(details, "Approved actions", event.approved_action_count);
        pushNum(details, "Approved mutating", event.approved_mutating_action_count);
        pushRow(details, "Disposition", disposition);
      }
      return {
        ...base,
        title: `${nodeTitle(event)} done`,
        summary: parts.length > 0 ? parts.join(" · ") : "Finished",
        tone: "nominal",
      };
    }

    case "tool_call": {
      const tool = text(event.tool);
      pushRow(details, "Tool", tool);
      if (event.input && typeof event.input === "object") {
        pushRow(details, "Input", JSON.stringify(event.input));
      }
      pushRow(details, "Output", text(event.output_summary));
      const ok = bool(event.ok);
      return {
        ...base,
        title: tool ? humanize(tool) : "Tool call",
        summary: text(event.output_summary) ?? (ok === false ? "Failed" : "Called"),
        tone: ok === false ? "critical" : "neutral",
      };
    }

    case "retrieval": {
      const insufficient = bool(event.insufficient_sop_evidence) ?? false;
      pushRow(details, "Query", text(event.query));
      pushNum(details, "Candidates", event.candidate_count);
      pushNum(details, "Dense candidates", event.dense_candidates);
      pushNum(details, "Lexical candidates", event.lexical_candidates);
      pushNum(details, "Best dense score", event.best_dense_score);
      pushNum(details, "Abstention threshold", event.abstention_threshold);
      pushRow(details, "Abstention reason", text(event.abstention_reason));
      pushList(details, "Citation ids", event.citation_ids);
      const parts = [formatMs(num(event.latency_ms))];
      const count = num(event.candidate_count);
      if (count !== null) parts.push(`${count} candidates`);
      const best = num(event.best_dense_score);
      if (best !== null) parts.push(`best dense ${formatScore(best)}`);
      if (insufficient) parts.push("below evidence threshold");
      return {
        ...base,
        title: "SOP retrieval",
        summary: parts.filter(Boolean).join(" · "),
        tone: insufficient ? "warning" : "neutral",
      };
    }

    case "llm_call": {
      const model = text(event.model_used);
      pushRow(details, "Model", model);
      pushRow(details, "Provider", text(event.provider));
      pushRow(details, "Purpose", text(event.purpose));
      pushNum(details, "Prompt tokens", event.prompt_tokens);
      pushNum(details, "Completion tokens", event.completion_tokens);
      const cost = num(event.estimated_cost_usd);
      if (cost !== null) pushRow(details, "Estimated cost", formatUsd(cost));
      const ttft = num(event.ttft_ms);
      if (ttft !== null) pushRow(details, "Time to first token", formatMs(ttft));
      const total = num(event.total_latency_ms);
      if (total !== null) pushRow(details, "Total latency", formatMs(total));
      pushNum(details, "Retries", event.retry_count);
      pushRow(details, "Fallback used", String(bool(event.fallback_used) ?? false));
      pushNum(details, "Confidence", event.confidence);
      const parts: string[] = [];
      if (model) parts.push(model);
      if (total !== null) parts.push(formatMs(total));
      const tokens = [num(event.prompt_tokens), num(event.completion_tokens)];
      if (tokens.every((value) => value !== null)) {
        parts.push(`${formatTokens(tokens[0])} in / ${formatTokens(tokens[1])} out`);
      }
      if (bool(event.fallback_used)) parts.push("fallback");
      return {
        ...base,
        title: "Draft action plan (LLM)",
        summary: parts.join(" · ") || "Model call",
        tone: bool(event.fallback_used) ? "warning" : "neutral",
      };
    }

    case "llm_retry":
    case "llm_fallback": {
      pushRow(details, "Model", text(event.model_used));
      pushRow(details, "Reason", text(event.reason) ?? text(event.error));
      pushNum(details, "Attempt", event.attempt);
      return {
        ...base,
        title: event.type === "llm_retry" ? "LLM retry" : "LLM fallback",
        summary: text(event.reason) ?? text(event.model_used) ?? "Provider switched",
        tone: "warning",
      };
    }

    case "citation_filter": {
      pushRow(details, "Source", text(event.source));
      pushNum(details, "Kept", event.kept_count);
      pushNum(details, "Dropped", event.dropped_count);
      pushList(details, "Dropped ids", event.dropped_citation_ids);
      const kept = num(event.kept_count);
      const dropped = num(event.dropped_count);
      return {
        ...base,
        title: "Citation filter",
        summary:
          kept !== null || dropped !== null
            ? `${kept ?? 0} kept · ${dropped ?? 0} dropped`
            : "Checked citations against retrieved chunks",
        tone: dropped !== null && dropped > 0 ? "warning" : "neutral",
      };
    }

    case "action_guard": {
      const withheld = num(event.withheld_count);
      const insufficient = bool(event.insufficient_sop_evidence) ?? false;
      pushRow(details, "Reason", text(event.reason));
      pushNum(details, "Withheld actions", withheld);
      pushRow(details, "Insufficient evidence", String(insufficient));
      pushList(details, "Withheld", event.withheld_mutating_actions);
      const parts: string[] = [];
      if (withheld !== null) parts.push(`${withheld} mutating withheld`);
      if (insufficient) parts.push("SOP evidence below threshold");
      return {
        ...base,
        title: "Action guard",
        summary: parts.join(" · ") || "Checked mutating actions",
        tone: "warning",
      };
    }

    case "interrupt":
      return {
        ...base,
        title: "Human approval gate",
        summary: "Waiting for operator decision before any webhook is sent",
        tone: "warning",
      };

    case "approval": {
      const decision = text(event.decision) ?? "decision";
      const reason = text(event.reason_tag);
      pushRow(details, "Decision", decision);
      pushRow(details, "Reason tag", reason);
      pushRow(details, "Notes", text(event.notes));
      pushList(details, "Edited fields", event.edited_fields);
      return {
        ...base,
        title: "Operator decision",
        summary: reason ? `${humanize(decision)} · ${humanize(reason)}` : humanize(decision),
        tone: decision === "reject" ? "critical" : decision === "edit" ? "warning" : "nominal",
      };
    }

    case "final": {
      const disposition = text(event.disposition);
      pushRow(details, "Disposition", disposition);
      pushNum(details, "Approved actions", event.approved_action_count);
      pushNum(details, "Approved mutating", event.approved_mutating_action_count);
      pushNum(details, "Citations", event.citation_count);
      pushRow(details, "Severity", text(event.severity));
      const finalPayload = event.final_payload;
      if (finalPayload) {
        const cost = finalPayload.estimated_cost_usd;
        pushRow(details, "Model", finalPayload.model_used);
        pushRow(details, "Estimated cost", cost !== undefined ? formatUsd(cost) : null);
        pushNum(details, "Total latency", finalPayload.total_latency_ms);
      }
      return {
        ...base,
        title: "Run finalized",
        summary: disposition
          ? `${humanize(disposition)}${finalPayload ? ` · ${finalPayload.model_used ?? "model unknown"}` : ""}`
          : "Final payload recorded",
        tone: disposition === "rejected" ? "critical" : "nominal",
      };
    }

    case "error":
      pushRow(details, "Message", text(event.message));
      pushRow(details, "Stage", text(event.stage));
      return {
        ...base,
        title: "Run error",
        summary: text(event.message) ?? "The agent reported an error",
        tone: "critical",
      };

    default:
      return {
        ...base,
        title: humanize(event.type),
        summary: null,
        tone: "neutral",
      };
  }
}

export function describeTrace(events: readonly AgentTraceEvent[]): TraceView[] {
  return [...events].sort((a, b) => a.seq - b.seq).map(describeTraceEvent);
}

export interface TraceJson {
  text: string;
  /** True when leading events were left out to stay under the character cap. */
  omitted: boolean;
}

/** Pretty JSON of a trace for the raw code panel, capped to keep the page light. */
export function traceToJson(events: readonly AgentTraceEvent[], maxChars = 24_000): TraceJson {
  if (events.length === 0) return { text: "[]", omitted: false };
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  // Drop the bulky duplicated final payload; the run summary already shows it.
  const trimmed = sorted.map((event) => {
    if (event.type !== "final" || !event.final_payload) return event;
    const { final_payload: _final, ...rest } = event;
    return { ...rest, final_payload: "(omitted here; shown in the run summary)" };
  });
  const full = JSON.stringify(trimmed, null, 2);
  if (full.length <= maxChars) return { text: full, omitted: false };

  const kept: unknown[] = [];
  let size = 2;
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const chunk = JSON.stringify(trimmed[i], null, 2).length + 2;
    if (size + chunk > maxChars && kept.length > 0) break;
    kept.unshift(trimmed[i]);
    size += chunk;
  }
  return { text: JSON.stringify(kept, null, 2), omitted: kept.length < trimmed.length };
}
