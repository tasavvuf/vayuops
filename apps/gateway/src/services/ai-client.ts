import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";

export class AiServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "AiServiceError";
  }
}

export class AiServiceUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AiServiceUnavailableError";
  }
}

export interface AiRequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface AiSite {
  id: string;
  name: string;
  site_type: string;
  lat: number;
  lon: number;
  risk_thresholds: Record<string, unknown>;
  webhook_url?: string | null;
  [key: string]: unknown;
}

export interface UploadSopInput {
  workspace: string;
  title?: string | null;
  filename: string;
  contentType: string;
  fileStream: AsyncIterable<Uint8Array>;
  signal?: AbortSignal;
}

function cleanHeaderValue(value: string): string {
  return value.replace(/[\r\n"]/g, " ").trim();
}

function errorMessageFromBody(body: unknown, fallback: string): string {
  if (typeof body === "string" && body.trim()) return body.slice(0, 500);
  if (body && typeof body === "object") {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (detail !== undefined) return JSON.stringify(detail).slice(0, 500);
    const message = (body as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return fallback;
}

export function aiServiceError(status: number, body: unknown): AiServiceError {
  return new AiServiceError(
    status,
    errorMessageFromBody(body, `ai-service returned HTTP ${status}`),
    body,
  );
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export class AiServiceClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: { baseUrl: string; fetchImpl?: typeof fetch }) {
    this.baseUrl = deps.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private url(path: string, query?: AiRequestOptions["query"]): string {
    const params = new URLSearchParams();
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) params.set(key, String(value));
      }
    }
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return `${this.baseUrl}${path}${suffix}`;
  }

  async requestJson<T>(
    method: string,
    path: string,
    options: AiRequestOptions = {},
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path, options.query), {
        method,
        headers: {
          accept: "application/json",
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new AiServiceUnavailableError("ai-service is unreachable", { cause: error });
    }
    const body = await parseBody(response);
    if (!response.ok) {
      throw aiServiceError(response.status, body);
    }
    return body as T;
  }

  listSites(signal?: AbortSignal): Promise<AiSite[]> {
    return this.requestJson<AiSite[]>("GET", "/sites", { signal });
  }

  async findSite(siteId: string, signal?: AbortSignal): Promise<AiSite | null> {
    const sites = await this.listSites(signal);
    return sites.find((site) => site.id === siteId) ?? null;
  }

  seedSites(signal?: AbortSignal): Promise<unknown> {
    return this.requestJson("POST", "/sites/seed", { signal });
  }

  createSite(body: Record<string, unknown>, signal?: AbortSignal): Promise<AiSite> {
    return this.requestJson<AiSite>("POST", "/sites", { body, signal });
  }

  listHazards(
    filters: { limit?: number; maxDistanceKm?: number } = {},
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    return this.requestJson("GET", "/hazards", {
      query: { limit: filters.limit, max_distance_km: filters.maxDistanceKm },
      signal,
    });
  }

  listSnapshots(siteId: string, limit?: number, signal?: AbortSignal): Promise<unknown[]> {
    return this.requestJson("GET", "/snapshots", {
      query: { site_id: siteId, limit },
      signal,
    });
  }

  listPredictions(
    filters: { siteId?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    return this.requestJson("GET", "/predictions", {
      query: { site_id: filters.siteId, limit: filters.limit },
      signal,
    });
  }

  ingestHazards(body: { limit?: number } = {}, signal?: AbortSignal): Promise<unknown> {
    return this.requestJson("POST", "/ingest/hazards", { body, signal });
  }

  ingestWeather(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.requestJson("POST", "/ingest/weather", { body, signal });
  }

  predictRisk(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.requestJson("POST", "/ml/predict", { body, signal });
  }

  listSopDocuments(workspace: string, limit?: number, signal?: AbortSignal): Promise<unknown[]> {
    return this.requestJson("GET", "/rag/documents", {
      query: { workspace, limit },
      signal,
    });
  }

  searchSops(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.requestJson("POST", "/rag/search", { body, signal });
  }

  async getAgentRun(threadId: string, signal?: AbortSignal): Promise<unknown> {
    return this.requestJson("GET", `/agent/runs/${encodeURIComponent(threadId)}`, { signal });
  }

  async openAgentRunStream(
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.openStream("/agent/runs/stream", payload, signal);
  }

  async resumeAgentRun(
    threadId: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.openStream(
      `/agent/runs/${encodeURIComponent(threadId)}/resume`,
      payload,
      signal,
    );
  }

  private async openStream(
    path: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(this.url(path), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new AiServiceUnavailableError("ai-service is unreachable", { cause: error });
    }
  }

  /**
   * Stream a PDF to the AI service as multipart/form-data without buffering it.
   * Form fields are written ahead of the file part, so `title` must already be known.
   */
  async uploadSop(
    input: UploadSopInput,
  ): Promise<{ status: number; body: unknown; ok: boolean }> {
    const boundary = `----vayuops${randomBytes(12).toString("hex")}`;
    const workspace = cleanHeaderValue(input.workspace).toLowerCase();
    const title = input.title ? cleanHeaderValue(input.title).slice(0, 200) : "";
    const filename = cleanHeaderValue(input.filename || "sop.pdf").slice(0, 200) || "sop.pdf";
    const contentType = input.contentType || "application/pdf";

    let prefix = `--${boundary}\r\nContent-Disposition: form-data; name="workspace"\r\n\r\n${workspace}\r\n`;
    if (title) {
      prefix += `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${title}\r\n`;
    }
    prefix +=
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`;
    const prefixBuffer = Buffer.from(prefix, "utf8");
    const suffixBuffer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");

    async function* generate(): AsyncGenerator<Buffer> {
      yield prefixBuffer;
      for await (const chunk of input.fileStream) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      yield suffixBuffer;
    }

    const body = Readable.from(generate());
    let response: Response;
    try {
      const init = {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body,
        duplex: "half",
        signal: input.signal,
      } as RequestInit;
      response = await this.fetchImpl(this.url("/rag/ingest"), init);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw new AiServiceUnavailableError("ai-service is unreachable", { cause: error });
    }
    const parsed = await parseBody(response);
    return { status: response.status, body: parsed, ok: response.ok };
  }
}
