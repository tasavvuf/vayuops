import { apiFetch, apiStream, gatewayBaseUrl } from "./api";
import type {
  AgentRun,
  AgentRunListResponse,
  AgentRunStatus,
  ApprovalDecisionRequest,
  CreateRunRequest,
  CreateSiteRequest,
  HazardEvent,
  IngestHazardsRequest,
  IngestHazardsResponse,
  IngestWeatherRequest,
  IngestWeatherResponse,
  LoginRequest,
  LoginResponse,
  MeResponse,
  MockReceiverEvent,
  ObservabilitySummary,
  PredictRequest,
  RagDocument,
  RagIngestResponse,
  RagSearchRequest,
  RagSearchResponse,
  RiskPrediction,
  Site,
  SiteSeedResponse,
  WeatherSnapshot,
  WebhookDeliveryResult,
  WebhookEndpoint,
  WebhookTestPingResult,
  WorkspaceSettings,
} from "./types";

type QueryValue = string | number | boolean | null | undefined;

/** Build a query string, skipping empty values. Returns "" when nothing is set. */
export function buildQuery(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

/** One function per gateway endpoint the console calls. */
export const gateway = {
  health(signal?: AbortSignal) {
    return apiFetch<{ status: string; service: string; ai_service_url?: string }>("/health", {
      token: null,
      signal,
    });
  },

  // -- Auth -----------------------------------------------------------------
  login(body: LoginRequest, signal?: AbortSignal) {
    return apiFetch<LoginResponse>("/api/auth/login", {
      method: "POST",
      body,
      token: null,
      signal,
    });
  },
  me(signal?: AbortSignal) {
    return apiFetch<MeResponse>("/api/auth/me", { signal });
  },

  // -- Sites, weather, hazards, risk -----------------------------------------
  listSites(signal?: AbortSignal) {
    return apiFetch<Site[]>("/api/sites", { signal });
  },
  createSite(body: CreateSiteRequest, signal?: AbortSignal) {
    return apiFetch<Site>("/api/sites", { method: "POST", body, signal });
  },
  seedSites(signal?: AbortSignal) {
    return apiFetch<SiteSeedResponse>("/api/sites/seed", { method: "POST", signal });
  },
  listHazards(
    filters: { limit?: number; maxDistanceKm?: number } = {},
    signal?: AbortSignal,
  ) {
    const query = buildQuery({ limit: filters.limit, max_distance_km: filters.maxDistanceKm });
    return apiFetch<HazardEvent[]>(`/api/hazards${query}`, { signal });
  },
  ingestHazards(body: IngestHazardsRequest = {}, signal?: AbortSignal) {
    return apiFetch<IngestHazardsResponse>("/api/hazards/ingest", {
      method: "POST",
      body,
      signal,
    });
  },
  listWeather(siteId: string, limit?: number, signal?: AbortSignal) {
    const query = buildQuery({ site_id: siteId, limit });
    return apiFetch<WeatherSnapshot[]>(`/api/weather${query}`, { signal });
  },
  ingestWeather(body: IngestWeatherRequest = {}, signal?: AbortSignal) {
    return apiFetch<IngestWeatherResponse>("/api/weather/ingest", {
      method: "POST",
      body,
      signal,
    });
  },
  listPredictions(
    filters: { siteId?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    const query = buildQuery({ site_id: filters.siteId, limit: filters.limit });
    return apiFetch<RiskPrediction[]>(`/api/predictions${query}`, { signal });
  },
  predictRisk(body: PredictRequest = {}, signal?: AbortSignal) {
    return apiFetch<RiskPrediction>("/api/risk/predict", { method: "POST", body, signal });
  },

  // -- SOP RAG --------------------------------------------------------------
  listSops(limit?: number, signal?: AbortSignal) {
    return apiFetch<RagDocument[]>(`/api/sops${buildQuery({ limit })}`, { signal });
  },
  /**
   * Upload one PDF. `title` must be appended before `file`: the gateway's
   * streaming multipart parser only forwards text fields seen before the file.
   */
  uploadSop(input: { title: string; file: File }, signal?: AbortSignal) {
    const form = new FormData();
    if (input.title.trim()) form.append("title", input.title.trim());
    form.append("file", input.file, input.file.name);
    return apiFetch<RagIngestResponse>("/api/sops", { method: "POST", form, signal });
  },
  searchSops(body: RagSearchRequest, signal?: AbortSignal) {
    return apiFetch<RagSearchResponse>("/api/sops/search", { method: "POST", body, signal });
  },

  // -- Agent runs -----------------------------------------------------------
  streamRun(body: CreateRunRequest, signal?: AbortSignal) {
    return apiStream("/api/runs", { body, signal });
  },
  listRuns(
    params: { status?: AgentRunStatus; siteId?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ) {
    const query = buildQuery({
      status: params.status,
      site_id: params.siteId,
      limit: params.limit,
      offset: params.offset,
    });
    return apiFetch<AgentRunListResponse>(`/api/runs${query}`, { signal });
  },
  getRun(id: string, signal?: AbortSignal) {
    return apiFetch<AgentRun>(`/api/runs/${encodeURIComponent(id)}`, { signal });
  },
  listRunDeliveries(id: string, signal?: AbortSignal) {
    return apiFetch<{ deliveries: WebhookDeliveryResult[] }>(
      `/api/runs/${encodeURIComponent(id)}/deliveries`,
      { signal },
    );
  },
  streamDecision(id: string, body: ApprovalDecisionRequest, signal?: AbortSignal) {
    return apiStream(`/api/runs/${encodeURIComponent(id)}/decision`, { body, signal });
  },

  // -- Admin / onboarding ---------------------------------------------------
  getWorkspace(signal?: AbortSignal) {
    return apiFetch<{ workspace: WorkspaceSettings }>("/api/admin/workspace", { signal });
  },
  listWebhookEndpoints(signal?: AbortSignal) {
    return apiFetch<{ endpoints: WebhookEndpoint[] }>("/api/admin/webhook-endpoints", { signal });
  },
  createWebhookEndpoint(
    body: { name: string; url: string; secret: string; site_id?: string | null },
    signal?: AbortSignal,
  ) {
    return apiFetch<{ endpoint: WebhookEndpoint }>("/api/admin/webhook-endpoints", {
      method: "POST",
      body,
      signal,
    });
  },
  updateWebhookEndpoint(
    id: string,
    body: {
      name?: string;
      url?: string;
      secret?: string;
      site_id?: string | null;
      active?: boolean;
    },
    signal?: AbortSignal,
  ) {
    return apiFetch<{ endpoint: WebhookEndpoint }>(
      `/api/admin/webhook-endpoints/${encodeURIComponent(id)}`,
      { method: "PATCH", body, signal },
    );
  },
  deleteWebhookEndpoint(id: string, signal?: AbortSignal) {
    return apiFetch<void>(`/api/admin/webhook-endpoints/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
    });
  },
  testWebhookEndpoint(id: string, signal?: AbortSignal) {
    return apiFetch<WebhookTestPingResult>(
      `/api/admin/webhook-endpoints/${encodeURIComponent(id)}/test`,
      { method: "POST", signal },
    );
  },
  listMockEvents(limit = 50, signal?: AbortSignal) {
    return apiFetch<{ events: MockReceiverEvent[] }>(
      `/api/mock-erp-webhook/events${buildQuery({ limit })}`,
      { signal },
    );
  },
  getObservability(signal?: AbortSignal) {
    return apiFetch<ObservabilitySummary>("/api/observability/summary", { signal });
  },
  /** URL operators paste into a webhook endpoint to hit the local mock receiver. */
  mockReceiverUrl() {
    return `${gatewayBaseUrl()}/api/mock-erp-webhook`;
  },
};

export type GatewayClient = typeof gateway;
