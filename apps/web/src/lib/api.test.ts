import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  DEFAULT_GATEWAY_URL,
  apiFetch,
  apiStream,
  errorMessage,
  gatewayBaseUrl,
  getToken,
  setToken,
} from "./api";

const originalFetch = globalThis.fetch;
const originalBase = process.env.NEXT_PUBLIC_GATEWAY_URL;

function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const spy = vi.fn(async (input: RequestInfo | URL, init: RequestInit) => {
    return handler(String(input), init);
  });
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

async function captureError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    return error as ApiError;
  }
  throw new Error("expected promise to reject");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  setToken(null);
  delete process.env.NEXT_PUBLIC_GATEWAY_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalBase === undefined) delete process.env.NEXT_PUBLIC_GATEWAY_URL;
  else process.env.NEXT_PUBLIC_GATEWAY_URL = originalBase;
});

describe("gatewayBaseUrl", () => {
  it("falls back to localhost and trims trailing slashes", () => {
    expect(gatewayBaseUrl()).toBe(DEFAULT_GATEWAY_URL);
    process.env.NEXT_PUBLIC_GATEWAY_URL = "https://api.vayuops.test///";
    expect(gatewayBaseUrl()).toBe("https://api.vayuops.test");
    process.env.NEXT_PUBLIC_GATEWAY_URL = "   ";
    expect(gatewayBaseUrl()).toBe(DEFAULT_GATEWAY_URL);
  });
});

describe("apiFetch", () => {
  it("sends JSON bodies with the stored bearer token", async () => {
    process.env.NEXT_PUBLIC_GATEWAY_URL = "http://gateway.test/";
    setToken("tok-123");
    const spy = mockFetch(() => jsonResponse({ ok: true }));

    const result = await apiFetch<{ ok: boolean }>("/api/runs", {
      method: "POST",
      body: { site_id: "site-1" },
    });

    expect(result).toEqual({ ok: true });
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe("http://gateway.test/api/runs");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer tok-123");
    expect(headers["content-type"]).toBe("application/json");
    expect(init.body).toBe('{"site_id":"site-1"}');
  });

  it("omits the Authorization header when no token is set or the caller overrides it", async () => {
    const spy = mockFetch(() => jsonResponse({}));
    await apiFetch("/api/sites");
    let headers = spy.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();

    setToken("stored");
    await apiFetch("/api/auth/login", { method: "POST", body: {}, token: null });
    headers = spy.mock.calls[1][1].headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("returns undefined for 204 responses and sends FormData untouched", async () => {
    const spy = mockFetch(() => new Response(null, { status: 204 }));
    const result = await apiFetch("/api/admin/webhook-endpoints/x", { method: "DELETE" });
    expect(result).toBeUndefined();

    const form = new FormData();
    form.append("title", "Cyclone SOP");
    await apiFetch("/api/sops", { method: "POST", form });
    const headers = spy.mock.calls[1][1].headers as Record<string, string>;
    expect(headers["content-type"]).toBeUndefined();
    expect(spy.mock.calls[1][1].body).toBe(form);
  });

  it("maps error bodies with issues and detail into ApiError", async () => {
    mockFetch(() =>
      jsonResponse(
        {
          error: "validation_error",
          detail: "request body is invalid",
          issues: [{ path: ["site_id"], message: "required" }],
        },
        400,
      ),
    );
    const error = await captureError(apiFetch("/api/runs", { method: "POST", body: {} }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(error.code).toBe("validation_error");
    expect(error.issues).toHaveLength(1);
    expect(errorMessage(error)).toBe("request body is invalid: site_id required");
  });

  it("falls back to the error code when detail is missing and keeps plain text bodies", async () => {
    mockFetch(() => jsonResponse({ error: "run_not_found" }, 404));
    const missing = await captureError(apiFetch("/api/runs/nope"));
    expect(missing).toBeInstanceOf(ApiError);
    expect(missing.message).toBe("run_not_found");
    expect(errorMessage(missing)).toBe("run_not_found");

    mockFetch(() => new Response("upstream exploded", { status: 502 }));
    const textError = await captureError(apiFetch("/api/runs"));
    expect(textError.status).toBe(502);
    expect(textError.code).toBe("http_502");
    expect(textError.message).toBe("upstream exploded");
  });

  it("wraps network failures in a network_error ApiError and rethrows aborts", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const error = await captureError(apiFetch("/api/sites"));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(0);
    expect(error.isNetworkError).toBe(true);
    expect(error.message).toContain("cannot reach the gateway");

    const controller = new AbortController();
    controller.abort();
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;
    await expect(
      apiFetch("/api/sites", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("apiStream", () => {
  it("posts JSON with the token and returns the response on success", async () => {
    setToken("tok-stream");
    const spy = mockFetch(
      () => new Response("event: done\ndata: {}\n\n", { status: 200 }),
    );
    const response = await apiStream("/api/runs/1/decision", {
      body: { decision: "approve", reason_tag: "good" },
    });
    expect(response.status).toBe(200);
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe(`${DEFAULT_GATEWAY_URL}/api/runs/1/decision`);
    if (!init) throw new Error("expected a fetch init");
    const headers = init.headers as Record<string, string>;
    expect(headers.accept).toBe("text/event-stream");
    expect(headers.authorization).toBe("Bearer tok-stream");
    expect(init.body).toBe('{"decision":"approve","reason_tag":"good"}');
  });

  it("throws ApiError with the gateway code for non-2xx stream responses", async () => {
    mockFetch(() =>
      jsonResponse({ error: "decision_in_progress", detail: "already claimed" }, 409),
    );
    const error = await captureError(apiStream("/api/runs/1/decision", { body: {} }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(409);
    expect(error.code).toBe("decision_in_progress");
  });
});

describe("token store", () => {
  it("keeps the token in memory when no browser storage exists", () => {
    setToken("abc");
    expect(getToken()).toBe("abc");
    setToken(null);
    expect(getToken()).toBeNull();
  });
});
