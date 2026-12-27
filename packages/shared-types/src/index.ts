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
