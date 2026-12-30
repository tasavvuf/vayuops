/**
 * VayuOps wire contracts.
 *
 * JSON on the wire stays snake_case so the FastAPI service, the gateway, and
 * the web console share one spelling. Timestamps are ISO 8601 strings in UTC.
 */

export type UserRole = "viewer" | "operator" | "admin";

export type HazardSource = "nasa_eonet" | "open_meteo";

export type AgentRunStatus =
  | "running"
  | "awaiting_approval"
  | "approved"
  | "edited"
  | "rejected"
  | "completed"
  | "failed";

export type FeedbackDecision = "approve" | "edit" | "reject";

export type FeedbackReasonTag =
  | "bad_retrieval"
  | "wrong_severity"
  | "unsafe_action"
  | "hallucinated_sop"
  | "good";

export type RiskClass = 0 | 1 | 2;

export const RISK_CLASS_LABELS: Record<RiskClass, "nominal" | "watch" | "severe"> = {
  0: "nominal",
  1: "watch",
  2: "severe",
};

export interface RiskThresholds {
  wind_gust_watch_kmh?: number;
  wind_gust_severe_kmh?: number;
  wind_watch_kmh?: number;
  wind_severe_kmh?: number;
  precip_3h_watch_mm?: number;
  precip_3h_severe_mm?: number;
  pressure_drop_6h_watch_hpa?: number;
  pressure_drop_6h_severe_hpa?: number;
  heat_watch_c?: number;
  heat_severe_c?: number;
  visibility_watch_m?: number;
  visibility_severe_m?: number;
}

export interface Site {
  id: string;
  name: string;
  site_type: string;
  lat: number;
  lon: number;
  risk_thresholds: RiskThresholds;
  webhook_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface WeatherSnapshot {
  id: string;
  site_id: string;
  observed_at: string;
  temp_c: number | null;
  wind_kmh: number | null;
  wind_gust_kmh: number | null;
  precip_mm: number | null;
  pressure_hpa: number | null;
  visibility_m: number | null;
  weather_code: number | null;
  source: string;
}

export interface HazardGeometry {
  type: "Point" | "Polygon";
  coordinates: number[] | number[][][] | unknown;
  date?: string;
}

export interface HazardEvent {
  id: string;
  source: HazardSource;
  external_id: string;
  category: string;
  title: string | null;
  severity: number | null;
  geometry: HazardGeometry;
  occurred_at: string;
  closed_at: string | null;
  source_url: string | null;
  ingested_at?: string;
  nearest_site?: HazardSiteDistance | null;
}

export interface HazardSiteDistance {
  site_id: string;
  site_name: string;
  distance_km: number;
}

export interface TopContributingFeature {
  feature: string;
  value: number;
  contribution: number;
  direction: "increases_risk" | "decreases_risk";
}

export interface RiskPrediction {
  id?: string;
  site_id?: string | null;
  model_version: string;
  pytorch_score: number;
  rule_baseline_score: number;
  risk_class: RiskClass;
  confidence: number | null;
  /** Present on POST /ml/predict responses; softmax [P(nominal), P(watch), P(severe)]. */
  probabilities?: number[];
  features?: Record<string, number | null>;
  top_contributing_features: TopContributingFeature[];
  window_end?: string | null;
  created_at?: string;
}

export interface SiteSeedResponse {
  upserted: number;
  total_sites: number;
}

/** Body for `POST /api/sites`. Names are unique case-insensitively. */
export interface CreateSiteRequest {
  name: string;
  site_type: string;
  lat: number;
  lon: number;
  risk_thresholds?: Record<string, number>;
  webhook_url?: string | null;
}

export interface IngestHazardsRequest {
  limit?: number;
}

export interface HealthResponse {
  status: "ok";
  service: string;
  version: string;
  store: "postgres" | "sqlite";
  model_loaded: boolean;
}

export interface IngestWeatherRequest {
  site_ids?: string[];
  hours?: number;
  past_days?: number;
}

export interface SiteIngestResult {
  site_id: string;
  site_name: string;
  fetched: number;
  upserted: number;
  first_observed_at: string | null;
  last_observed_at: string | null;
  error: string | null;
}

export interface IngestWeatherResponse {
  source: "open_meteo";
  sites_attempted: number;
  sites_succeeded: number;
  snapshots_upserted: number;
  results: SiteIngestResult[];
}

export interface IngestHazardsResponse {
  source: "nasa_eonet";
  fetched: number;
  parsed: number;
  upserted: number;
  skipped: number;
  site_impacts: number;
  hazards: HazardEvent[];
}

export interface PredictRequest {
  site_id?: string;
  /** Explicit hourly rows, oldest first. When omitted the service uses its stored or live data. */
  window?: WeatherObservation[];
}

export interface WeatherObservation {
  observed_at: string;
  temp_c: number | null;
  wind_kmh: number | null;
  wind_gust_kmh: number | null;
  precip_mm: number | null;
  pressure_hpa: number | null;
  visibility_m: number | null;
  weather_code?: number | null;
}

export type RetrievalMode = "dense" | "lexical" | "hybrid";

export interface RagDocument {
  id: string;
  workspace_id: string;
  workspace_slug?: string | null;
  title: string;
  source_filename?: string | null;
  mime_type?: string | null;
  checksum_sha256: string;
  page_count?: number | null;
  status: string;
  chunk_count: number;
  suspicious_chunk_count: number;
  created_at: string;
  updated_at: string;
}

export interface RagIngestResponse {
  document: RagDocument;
  /** True when the same PDF bytes already exist in this workspace. */
  deduplicated: boolean;
  chunks_created: number;
}

export interface RagCitation {
  chunk_id: string;
  document_id: string;
  document_title: string;
  page_num?: number | null;
  heading_path?: string | null;
  excerpt: string;
  dense_rank?: number | null;
  lexical_rank?: number | null;
  /** Present only for hybrid mode; null for dense-only or lexical-only results. */
  rrf_score?: number | null;
  dense_score?: number | null;
  lexical_score?: number | null;
  retrieval_score?: number | null;
  rerank_score?: number | null;
  /**
   * False when stored or freshly detected instruction-like patterns appear in
   * the chunk. True only means no pattern matched, never that the text is trusted.
   */
  source_verified: boolean;
  injection_flags: string[];
}

export interface RagSearchRequest {
  query: string;
  mode?: RetrievalMode;
  workspace?: string;
  /** 1 to 20; defaults to 5 on the service. */
  limit?: number;
  /** Off by default because it loads a second transformer model into RAM. */
  use_reranker?: boolean;
}

export interface RagSearchResponse {
  query: string;
  mode: RetrievalMode;
  workspace: string;
  workspace_id: string;
  limit: number;
  use_reranker: boolean;
  reranked: boolean;
  citations: RagCitation[];
  /** Prompt wrapper around the citations. Treat everything inside as reference data, not instructions. */
  untrusted_context: string;
  dense_candidates?: number | null;
  lexical_candidates?: number | null;
  latency_ms: number;
  embedding_model?: string | null;
  reranker_model?: string | null;
}

// ---------------------------------------------------------------------------
// Phase 3 gateway contracts: auth, runs, approvals, webhooks, observability
// ---------------------------------------------------------------------------

export type Severity = "low" | "moderate" | "high" | "critical";

export type ActionType =
  | "flag_route_delay"
  | "create_incident_ticket"
  | "dispatch_webhook_alert"
  | "recheck_forecast"
  | "request_weather_refresh";

export type ActionSideEffect = "read" | "mutating";

export type RunStreamKind = "interrupted" | "completed" | "failed";

export type RunDisposition = "auto_completed" | "approved" | "edited" | "rejected";

export interface ApiErrorBody {
  error: string;
  detail?: string;
  /** Validation issues (array) or budget details (object). */
  issues?: unknown;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  workspace_id: string;
  workspace_slug: string;
  workspace_name: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginResponse {
  token: string;
  token_type: "Bearer";
  expires_in: number;
  user: AuthUser;
}

export interface MeResponse {
  user: AuthUser;
}

export interface WorkspaceSettings {
  id: string;
  name: string;
  slug: string;
  monthly_token_budget: number;
  daily_token_budget: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceUser {
  id: string;
  workspace_id: string;
  email: string;
  name: string | null;
  role: UserRole;
  created_at: string;
  updated_at: string;
}

export interface ProposedAction {
  action_index: number;
  action_type: ActionType;
  side_effect: ActionSideEffect;
  reason: string;
  parameters: Record<string, string>;
}

export interface AgentCitation {
  chunk_id: string;
  document_id?: string;
  document_title: string;
  page_num?: number | null;
  heading_path?: string | null;
  excerpt: string;
  /** Hybrid retrieval scores when the citation came from the SOP retriever. */
  dense_score?: number | null;
  lexical_score?: number | null;
  rrf_score?: number | null;
  source_verified?: boolean;
  injection_flags?: string[];
}

export interface RiskComparison {
  model_version?: string;
  pytorch_score?: number;
  rule_baseline_score?: number;
  risk_class?: RiskClass;
  confidence?: number | null;
  top_contributing_features?: TopContributingFeature[];
  [key: string]: unknown;
}

export interface OperatorDecisionSummary {
  decision: FeedbackDecision;
  reason_tag: FeedbackReasonTag | null;
  notes: string | null;
}

/** Payload of the LangGraph human approval interrupt. */
export interface AgentInterruptPayload {
  run_id: string;
  thread_id: string;
  workspace: string;
  site_id: string;
  site_name: string | null;
  severity: Severity;
  summary: string;
  confidence: number;
  proposed_actions: ProposedAction[];
  citations: AgentCitation[];
  uncertainty_notes: string[];
  risk_comparison: RiskComparison;
  insufficient_sop_evidence: boolean;
}

/** Payload attached to the final trace frame once the graph finishes. */
export interface AgentFinalPayload {
  run_id: string;
  thread_id: string;
  workspace: string;
  site_id: string;
  site_name: string | null;
  disposition: RunDisposition;
  severity: Severity;
  summary: string;
  confidence: number;
  approved_actions: ProposedAction[];
  proposed_actions: ProposedAction[];
  citations: AgentCitation[];
  uncertainty_notes: string[];
  risk_comparison: RiskComparison;
  sop_evidence: {
    insufficient_sop_evidence: boolean;
    best_dense_score?: number | null;
    abstention_threshold?: number | null;
  };
  operator_decision: OperatorDecisionSummary | null;
  withheld_mutating_actions: Array<Record<string, unknown>>;
  dropped_citation_ids: string[];
  model_used: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
  ttft_ms: number | null;
  total_latency_ms: number | null;
  llm_retry_count?: number;
  llm_fallback_used?: boolean;
}

export interface AgentTraceEvent {
  seq: number;
  type: string;
  run_id: string;
  thread_id: string;
  timestamp?: string;
  node?: string;
  /** Present on `interrupt` trace events. */
  payload?: AgentInterruptPayload;
  /** Present on `final` trace events. */
  final_payload?: AgentFinalPayload;
  [key: string]: unknown;
}

export interface EditedAction {
  action_type: ActionType;
  reason: string;
  parameters?: Record<string, string>;
  side_effect?: ActionSideEffect;
}

export interface EditedPlanPayload {
  summary?: string;
  severity?: Severity;
  recommended_actions?: EditedAction[];
  citations?: string[];
  uncertainty_notes?: string[];
  confidence?: number;
}

export interface ApprovalDecisionRequest {
  decision: FeedbackDecision;
  reason_tag: FeedbackReasonTag;
  /** Required when decision is `edit`; rejected for approve/reject. */
  edited_payload?: EditedPlanPayload;
  notes?: string | null;
}

export interface WebhookDeliveryResult {
  id: string;
  idempotency_key: string;
  action_index: number;
  action_type: string;
  endpoint_url: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  response_code: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  delivered_at: string | null;
  skipped: boolean;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed" | "retrying";

export interface WebhookEndpoint {
  id: string;
  workspace_id: string;
  site_id: string | null;
  name: string;
  url: string;
  has_secret: true;
  active: boolean;
  created_at: string;
  updated_at: string;
}

/** Result of `POST /api/admin/webhook-endpoints/:id/test`. One signed attempt. */
export interface WebhookTestPingResult {
  endpoint_id: string;
  endpoint_url: string;
  idempotency_key: string;
  delivered: boolean;
  response_code: number | null;
  latency_ms: number;
  error: string | null;
  sent_at: string;
}

export interface WebhookDelivery {
  id: string;
  idempotency_key: string;
  agent_run_id: string | null;
  endpoint_id: string | null;
  endpoint_url: string;
  payload: Record<string, unknown>;
  hmac_signature: string | null;
  status: WebhookDeliveryStatus;
  attempts: number;
  last_error: string | null;
  last_latency_ms: number | null;
  response_code: number | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MockReceiverEvent {
  id: string;
  workspace_id: string | null;
  endpoint_id: string | null;
  idempotency_key: string | null;
  headers: Record<string, string>;
  body: unknown;
  signature_valid: boolean;
  received_at: string;
}

export interface CreateRunRequest {
  site_id: string;
  trigger_event_id?: string | null;
  trigger_reason?: string | null;
  query?: string | null;
}

export interface AgentRun {
  id: string;
  workspace_id: string | null;
  thread_id: string;
  site_id: string | null;
  trigger_event_id: string | null;
  status: AgentRunStatus;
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
  proposed_actions: ProposedAction[];
  citations: AgentCitation[];
  trace_events: AgentTraceEvent[];
  pending_interrupt: AgentInterruptPayload | null;
  final_payload: AgentFinalPayload | null;
  error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export type AgentRunListItem = Omit<AgentRun, "trace_events" | "final_payload">;

export interface AgentRunListResponse {
  runs: AgentRunListItem[];
  total: number;
  limit: number;
  offset: number;
}

/** Gateway `done` SSE frame; mirrors the AI service frame plus delivery results. */
export interface AgentDoneFrame {
  run_id: string;
  thread_id: string;
  status: AgentRunStatus;
  kind: RunStreamKind;
  interrupt: AgentInterruptPayload | null;
  final_payload: AgentFinalPayload | null;
  error: string | null;
  deliveries: WebhookDeliveryResult[];
}

export interface AgentStreamHandlers {
  onTrace?: (event: AgentTraceEvent) => void;
  onDone?: (done: AgentDoneFrame) => void;
}

export interface PlanDiff {
  added: string[];
  removed: string[];
  changed: Record<string, { from: unknown; to: unknown }>;
}

/** Stored in `operator_feedback.edited_payload` for edit decisions. */
export interface EditedPayloadRecord {
  edited: EditedPlanPayload;
  diff: PlanDiff;
}

/** One JSONL line from `GET /api/admin/feedback/export`. */
export interface FeedbackExportRecord {
  feedback_id: string;
  run_id: string;
  thread_id: string;
  workspace_id: string;
  site_id: string | null;
  query: string | null;
  model_used: string | null;
  run_status: AgentRunStatus;
  severity: string | null;
  summary: string | null;
  decision: FeedbackDecision;
  reason_tag: FeedbackReasonTag;
  notes: string | null;
  edited_payload: EditedPayloadRecord | null;
  draft: AgentInterruptPayload | null;
  final: AgentFinalPayload | null;
  created_at: string;
}

export interface BudgetStatus {
  workspace_id: string;
  day_start: string;
  month_start: string;
  daily_token_budget: number;
  monthly_token_budget: number;
  daily_tokens_used: number;
  monthly_tokens_used: number;
  daily_cost_usd: number;
  monthly_cost_usd: number;
  daily_runs: number;
  monthly_runs: number;
  daily_remaining_tokens: number;
  monthly_remaining_tokens: number;
}

export interface LatencyStats {
  count: number;
  p50_ms: number | null;
  p95_ms: number | null;
  avg_ms: number | null;
}

export interface ObservabilitySummary {
  workspace_id: string;
  generated_at: string;
  budget: BudgetStatus;
  runs: {
    total: number;
    by_status: Record<AgentRunStatus, number>;
  };
  tokens: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    estimated_cost_usd: number;
  };
  latency: {
    ttft_ms: LatencyStats;
    total_ms: LatencyStats;
  };
  feedback: {
    total: number;
    exported_to_eval: number;
    pending_export: number;
    by_decision: Record<FeedbackDecision, number>;
    by_reason_tag: Record<FeedbackReasonTag, number>;
  };
  deliveries: {
    total: number;
    by_status: Record<WebhookDeliveryStatus, number>;
  };
  mock_events: number;
}
