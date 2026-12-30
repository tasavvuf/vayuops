/**
 * Transport for the VayuOps gateway.
 *
 * Everything here is plain fetch plus a small token store. Resource helpers
 * live in `gateway.ts`; keep this file free of endpoint knowledge so it stays
 * easy to test and reuse for streaming requests.
 */

export const DEFAULT_GATEWAY_URL = "http://localhost:8080";
export const TOKEN_STORAGE_KEY = "vayuops.token";
export const UNAUTHORIZED_EVENT = "vayuops:unauthorized";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly detail?: string,
    public readonly issues?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** True when the browser could not reach the gateway at all. */
  get isNetworkError(): boolean {
    return this.status === 0;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isForbidden(): boolean {
    return this.status === 403;
  }
}

export function gatewayBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_GATEWAY_URL?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_GATEWAY_URL;
  return base.replace(/\/+$/, "");
}

let memoryToken: string | null = null;
let tokenLoaded = false;

/** Current bearer token. Reads localStorage once on the client, never during import. */
export function getToken(): string | null {
  if (!tokenLoaded && typeof window !== "undefined") {
    tokenLoaded = true;
    try {
      memoryToken = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    } catch {
      memoryToken = null;
    }
  }
  return memoryToken;
}

export function setToken(token: string | null): void {
  memoryToken = token;
  tokenLoaded = true;
  if (typeof window === "undefined") return;
  try {
    if (token) window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Private mode or storage disabled: keep the in-memory token for this tab.
  }
}

function parseBody(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function errorFromResponse(status: number, body: unknown): ApiError {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const code = typeof record.error === "string" ? record.error : `http_${status}`;
    const detail = typeof record.detail === "string" ? record.detail : undefined;
    const issues = record.issues;
    const message = detail ?? (code === `http_${status}` ? `gateway returned HTTP ${status}` : code);
    return new ApiError(status, code, message, detail, issues);
  }
  if (typeof body === "string" && body.trim()) {
    return new ApiError(status, `http_${status}`, body.trim().slice(0, 300));
  }
  return new ApiError(status, `http_${status}`, `gateway returned HTTP ${status}`);
}

function networkError(path: string, error: unknown): ApiError {
  const reason = error instanceof Error ? error.message : String(error);
  return new ApiError(
    0,
    "network_error",
    `cannot reach the gateway at ${gatewayBaseUrl()} (${reason})`,
  );
}

function authHeaders(token: string | null | undefined): Record<string, string> {
  const value = token === undefined ? getToken() : token;
  return value ? { authorization: `Bearer ${value}` } : {};
}

function maybeNotifyUnauthorized(status: number, sentToken: boolean): void {
  if (status !== 401 || !sentToken) return;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
  }
}

export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** JSON body. Use `form` for multipart uploads instead. */
  body?: unknown;
  /** Multipart body. Sent as-is with no content-type header so the browser sets the boundary. */
  form?: FormData;
  /** Override the stored token (`null` sends no Authorization header). */
  token?: string | null;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

/** JSON request against the gateway. Throws `ApiError` on any non-2xx response. */
export async function apiFetch<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const { method = "GET", body, form, signal, headers = {} } = options;
  const token = options.token === undefined ? getToken() : options.token;
  const requestHeaders: Record<string, string> = {
    accept: "application/json",
    ...authHeaders(token),
    ...headers,
  };

  let payload: BodyInit | undefined;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    requestHeaders["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(`${gatewayBaseUrl()}${path}`, {
      method,
      headers: requestHeaders,
      body: payload,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw networkError(path, error);
  }

  if (response.status === 204) return undefined as T;
  const text = await response.text().catch(() => "");
  const parsed = parseBody(text);
  if (!response.ok) {
    maybeNotifyUnauthorized(response.status, Boolean(token));
    throw errorFromResponse(response.status, parsed);
  }
  return parsed as T;
}

/**
 * Open a POST request that responds with `text/event-stream`.
 *
 * Returns the raw `Response` so the caller can feed `response.body` into the
 * SSE reader. Non-2xx responses are turned into `ApiError` like JSON calls.
 */
export async function apiStream(
  path: string,
  options: { body?: unknown; token?: string | null; signal?: AbortSignal } = {},
): Promise<Response> {
  const { body, signal } = options;
  const token = options.token === undefined ? getToken() : options.token;
  let response: Response;
  try {
    response = await fetch(`${gatewayBaseUrl()}${path}`, {
      method: "POST",
      headers: {
        accept: "text/event-stream",
        "content-type": "application/json",
        ...authHeaders(token),
      },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw networkError(path, error);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    maybeNotifyUnauthorized(response.status, Boolean(token));
    throw errorFromResponse(response.status, parseBody(text));
  }
  return response;
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof DOMException && error.name === "AbortError"
  ) || (error instanceof Error && error.name === "AbortError");
}

/** Short, operator-readable message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.issues && Array.isArray(error.issues)) {
      const first = error.issues[0] as { path?: unknown; message?: unknown } | undefined;
      if (first && typeof first.message === "string") {
        const pathText = Array.isArray(first.path) ? first.path.join(".") : String(first.path ?? "");
        return pathText ? `${error.message}: ${pathText} ${first.message}` : `${error.message}: ${first.message}`;
      }
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
