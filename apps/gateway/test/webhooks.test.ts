import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { ensureWorkspace } from "../src/services/accounts.js";
import {
  computeIdempotencyKey,
  decryptSecret,
  encryptSecret,
  signWebhook,
  verifyWebhookSignature,
} from "../src/services/webhook-crypto.js";
import {
  WebhookService,
  type DispatchFinalPayload,
} from "../src/services/webhooks.js";
import {
  insertAgentRunRow,
  receiveBody,
  startHttpServer,
  testConfig,
  testDb,
  type TestServer,
} from "./helpers.js";

const MASTER_KEY = Buffer.alloc(32, 7);

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

async function makeServer(
  handler: Parameters<typeof startHttpServer>[0],
): Promise<TestServer> {
  const server = await startHttpServer(handler);
  cleanup.push(server.close);
  return server;
}

async function makeDb(): Promise<Db> {
  const db = await testDb();
  cleanup.push(db.close);
  return db;
}

function finalPayload(overrides: Partial<DispatchFinalPayload> = {}): DispatchFinalPayload {
  return {
    site_name: "Mundra Port",
    severity: "high",
    summary: "Severe gusts forecast over the terminal window.",
    disposition: "approved",
    operator_decision: { decision: "approve", reason_tag: "good", notes: null },
    approved_actions: [
      {
        action_index: 0,
        action_type: "flag_route_delay",
        side_effect: "mutating",
        reason: "Severe gusts exceed the route threshold.",
        parameters: { lane: "berth-4" },
      },
      {
        action_index: 1,
        action_type: "recheck_forecast",
        side_effect: "read",
        reason: "Confirm peak gust timing.",
        parameters: {},
      },
    ],
    ...overrides,
  };
}


describe("webhook secret encryption", () => {
  it("round-trips secrets with random IVs and AES-256-GCM", () => {
    const first = encryptSecret("whsec_demo_secret", MASTER_KEY);
    const second = encryptSecret("whsec_demo_secret", MASTER_KEY);
    expect(first).not.toBe(second);
    expect(first.startsWith("v1.")).toBe(true);
    expect(first).not.toContain("whsec_demo_secret");
    expect(decryptSecret(first, MASTER_KEY)).toBe("whsec_demo_secret");
    expect(decryptSecret(second, MASTER_KEY)).toBe("whsec_demo_secret");
  });

  it("rejects tampered ciphertext, wrong keys, and malformed payloads", () => {
    const encrypted = encryptSecret("whsec_demo_secret", MASTER_KEY);
    const parts = encrypted.split(".");
    const ciphertext = Buffer.from(parts[3]!, "base64url");
    ciphertext[0] = ciphertext[0]! ^ 0xff;
    const tampered = [parts[0], parts[1], parts[2], ciphertext.toString("base64url")].join(".");
    expect(() => decryptSecret(tampered, MASTER_KEY)).toThrow(/decrypt/);
    expect(() => decryptSecret(encrypted, Buffer.alloc(32, 8))).toThrow(/decrypt/);
    expect(() => decryptSecret("v2.a.b.c", MASTER_KEY)).toThrow(/format/);
    expect(() => decryptSecret("not-encrypted", MASTER_KEY)).toThrow(/format/);
    expect(() => encryptSecret("secret", Buffer.alloc(16))).toThrow(/32 bytes/);
  });
});

describe("HMAC webhook signing", () => {
  it("signs timestamp plus body and verifies in constant time", () => {
    const secret = "whsec_demo_secret";
    const timestamp = "1798545600";
    const body = '{"hello":"world"}';
    const signature = signWebhook(secret, timestamp, body);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signature).toBe(signWebhook(secret, timestamp, body));
    expect(verifyWebhookSignature(secret, timestamp, body, signature)).toBe(true);

    expect(verifyWebhookSignature(secret, timestamp, `${body} `, signature)).toBe(false);
    expect(verifyWebhookSignature(secret, "1798545601", body, signature)).toBe(false);
    expect(verifyWebhookSignature("other-secret", timestamp, body, signature)).toBe(false);
    expect(verifyWebhookSignature(secret, timestamp, body, signature.slice(0, -1) + "0")).toBe(
      false,
    );
    expect(verifyWebhookSignature(secret, timestamp, body, "md5=abc")).toBe(false);
    expect(
      verifyWebhookSignature(secret, timestamp, body, `sha256=${signature.slice(7).toUpperCase()}`),
    ).toBe(true);
  });

  it("computes deterministic idempotency keys from run, action index, and action type", () => {
    const key = computeIdempotencyKey("run-1", 0, "flag_route_delay");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe(computeIdempotencyKey("run-1", 0, "flag_route_delay"));
    expect(key).not.toBe(computeIdempotencyKey("run-2", 0, "flag_route_delay"));
    expect(key).not.toBe(computeIdempotencyKey("run-1", 1, "flag_route_delay"));
    expect(key).not.toBe(computeIdempotencyKey("run-1", 0, "create_incident_ticket"));
  });
});

describe("WebhookService dispatch", () => {
  async function setup(
    options: {
      handler?: Parameters<typeof startHttpServer>[0];
      env?: Record<string, string>;
      sleep?: (ms: number) => Promise<void>;
      createDefaultEndpoint?: boolean;
    } = {},
  ) {
    const db = await makeDb();
    const workspace = await ensureWorkspace(db, { slug: "default", name: "VayuOps Demo" });
    const config = testConfig(options.env);
    const sleeps: number[] = [];
    const service = new WebhookService({
      config,
      db,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (options.sleep) await options.sleep(ms);
      },
    });
    const server =
      options.handler === undefined
        ? await makeServer((_req, res) => res.writeHead(200).end("ok"))
        : await makeServer(options.handler);
    const secret = "whsec_super_secret_signing_key";
    const endpoint =
      options.createDefaultEndpoint === false
        ? null
        : await service.createEndpoint(workspace.id, {
            name: "Mock ERP",
            url: server.url,
            secret,
          });
    const run = await insertAgentRunRow(db, {
      id: "run-1234",
      threadId: "thread-1234",
      workspaceId: workspace.id,
      siteId: "site-1",
    });
    return { db, workspace, config, service, server, secret, endpoint, sleeps, run };
  }

  it("delivers an approved mutating action with signed headers and skips replays", async () => {
    const { db, workspace, service, server, secret, endpoint, run } = await setup();
    const payload = finalPayload();

    const endpointIdBefore = endpoint!.id;
    const first = await service.dispatchForRun({
      run,
      finalPayload: payload,
      workspaceSlug: workspace.slug,
    });

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      status: "delivered",
      attempts: 1,
      response_code: 200,
      skipped: false,
      action_type: "flag_route_delay",
      action_index: 0,
    });
    expect(first[0]!.idempotency_key).toBe(computeIdempotencyKey(run.id, 0, "flag_route_delay"));
    expect(first[0]!.endpoint_url).toBe(server.url);
    expect(server.requests).toHaveLength(1);

    const request = server.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.headers["x-vayuops-idempotency-key"]).toBe(first[0]!.idempotency_key);
    const timestamp = String(request.headers["x-vayuops-timestamp"]);
    expect(timestamp).toMatch(/^\d{10}$/);
    const signature = String(request.headers["x-vayuops-signature"]);
    expect(verifyWebhookSignature(secret, timestamp, request.body, signature)).toBe(true);
    expect(request.headers["x-vayuops-signature"]).toBe(signature);

    const body = receiveBody(request);
    expect(body).toMatchObject({
      delivery_id: first[0]!.id,
      idempotency_key: first[0]!.idempotency_key,
      event: "action.approved",
      run_id: run.id,
      thread_id: run.thread_id,
      workspace: "default",
      site_id: "site-1",
      site_name: "Mundra Port",
      severity: "high",
      disposition: "approved",
      action: {
        action_index: 0,
        action_type: "flag_route_delay",
        side_effect: "mutating",
        parameters: { lane: "berth-4" },
      },
      operator_decision: { decision: "approve", reason_tag: "good", notes: null },
    });
    expect(body.approved_at).toEqual(expect.any(String));

    const deliveries = await service.listDeliveriesForRun(run.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      idempotency_key: first[0]!.idempotency_key,
      status: "delivered",
      attempts: 1,
      response_code: 200,
      endpoint_id: endpointIdBefore,
      hmac_signature: signature,
    });
    expect(deliveries[0]!.last_latency_ms).toBeGreaterThanOrEqual(0);

    // A replay with the same run, action index, and action type does not POST again.
    const second = await service.dispatchForRun({
      run,
      finalPayload: payload,
      workspaceSlug: workspace.slug,
    });
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ skipped: true, status: "delivered", id: first[0]!.id });
    expect(server.requests).toHaveLength(1);
    const rows = await db.all("SELECT * FROM webhook_deliveries");
    expect(rows).toHaveLength(1);
  });

  it("retries with bounded exponential backoff and keeps the same body", async () => {
    let calls = 0;
    const { workspace, service, server, sleeps, run } = await setup({
      env: { WEBHOOK_BACKOFF_BASE_MS: "5", WEBHOOK_BACKOFF_MAX_MS: "20", WEBHOOK_MAX_ATTEMPTS: "4" },
      handler: (_req, res) => {
        calls += 1;
        if (calls < 3) {
          res.writeHead(503).end("try later");
          return;
        }
        res.writeHead(204).end();
      },
    });

    const [result] = await service.dispatchForRun({
      run,
      finalPayload: finalPayload(),
      workspaceSlug: workspace.slug,
    });

    expect(result).toMatchObject({
      status: "delivered",
      attempts: 3,
      response_code: 204,
      skipped: false,
      last_error: null,
    });
    expect(server.requests).toHaveLength(3);
    expect(sleeps).toEqual([5, 10]);
    expect(new Set(server.requests.map((request) => request.body)).size).toBe(1);
    for (const request of server.requests) {
      expect(
        verifyWebhookSignature(
          "whsec_super_secret_signing_key",
          String(request.headers["x-vayuops-timestamp"]),
          request.body,
          String(request.headers["x-vayuops-signature"]),
        ),
      ).toBe(true);
    }
    const deliveries = await service.listDeliveriesForRun(run.id);
    expect(deliveries[0]!.attempts).toBe(3);
    expect(deliveries[0]!.delivered_at).toEqual(expect.any(String));
  });

  it("stops immediately on a non-retryable 4xx response", async () => {
    const { workspace, service, server, sleeps, run } = await setup({
      handler: (_req, res) => res.writeHead(400).end("bad request"),
    });
    const [result] = await service.dispatchForRun({
      run,
      finalPayload: finalPayload(),
      workspaceSlug: workspace.slug,
    });
    expect(result).toMatchObject({ status: "failed", attempts: 1, response_code: 400 });
    expect(result!.last_error).toBe("HTTP 400");
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("marks the delivery failed after exhausting attempts", async () => {
    const { workspace, service, server, sleeps, run } = await setup({
      env: { WEBHOOK_BACKOFF_BASE_MS: "2", WEBHOOK_BACKOFF_MAX_MS: "3", WEBHOOK_MAX_ATTEMPTS: "3" },
      handler: (_req, res) => res.writeHead(503).end("down"),
    });
    const [result] = await service.dispatchForRun({
      run,
      finalPayload: finalPayload(),
      workspaceSlug: workspace.slug,
    });
    expect(result).toMatchObject({ status: "failed", attempts: 3, response_code: 503 });
    expect(server.requests).toHaveLength(3);
    expect(sleeps).toEqual([2, 3]);
    const deliveries = await service.listDeliveriesForRun(run.id);
    expect(deliveries[0]!.status).toBe("failed");
    expect(deliveries[0]!.attempts).toBe(3);
  });

  it("aborts a slow endpoint after the per-attempt timeout", async () => {
    const { workspace, service, sleeps, run } = await setup({
      env: { WEBHOOK_TIMEOUT_MS: "30", WEBHOOK_MAX_ATTEMPTS: "2", WEBHOOK_BACKOFF_BASE_MS: "1" },
      handler: (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200).end("too late");
        }, 250);
      },
    });
    const [result] = await service.dispatchForRun({
      run,
      finalPayload: finalPayload(),
      workspaceSlug: workspace.slug,
    });
    expect(result!.status).toBe("failed");
    expect(result!.attempts).toBe(2);
    expect(result!.last_error).toContain("timeout after 30 ms");
    expect(result!.last_latency_ms).toBeGreaterThanOrEqual(20);
    expect(result!.response_code).toBeNull();
    expect(sleeps).toEqual([1]);
  });

  it("prefers a site-bound endpoint over the workspace default and ignores inactive ones", async () => {
    const { db, workspace, service, server, secret, run } = await setup({
      createDefaultEndpoint: false,
    });
    const defaultEndpoint = await service.createEndpoint(workspace.id, {
      name: "Default",
      url: `${server.url}/default`,
      secret,
    });
    const siteServer = await makeServer((_req, res) => res.writeHead(200).end("site"));
    const siteEndpoint = await service.createEndpoint(workspace.id, {
      name: "Mundra ERP",
      url: siteServer.url,
      secret: "whsec_site_specific_key",
      site_id: "site-1",
    });

    const resolved = await service.resolveEndpoint(workspace.id, "site-1");
    expect(resolved?.id).toBe(siteEndpoint.id);
    expect((await service.resolveEndpoint(workspace.id, "site-2"))?.id).toBe(defaultEndpoint.id);

    const [result] = await service.dispatchForRun({
      run,
      finalPayload: finalPayload(),
      workspaceSlug: workspace.slug,
    });
    expect(result!.endpoint_url).toBe(siteServer.url);
    expect(siteServer.requests).toHaveLength(1);
    expect(server.requests).toHaveLength(0);
    expect(
      verifyWebhookSignature(
        "whsec_site_specific_key",
        String(siteServer.requests[0]!.headers["x-vayuops-timestamp"]),
        siteServer.requests[0]!.body,
        String(siteServer.requests[0]!.headers["x-vayuops-signature"]),
      ),
    ).toBe(true);

    await service.updateEndpoint(workspace.id, siteEndpoint.id, { active: false });
    expect((await service.resolveEndpoint(workspace.id, "site-1"))?.id).toBe(defaultEndpoint.id);
    const rows = await db.all("SELECT active FROM webhook_endpoints WHERE id = ?", [
      siteEndpoint.id,
    ]);
    expect(rows[0]!.active).toBe(0);
    const listed = await service.listEndpoints(workspace.id);
    expect(JSON.stringify(listed)).not.toContain("whsec_");
    expect(JSON.stringify(listed)).not.toContain("secret_encrypted");
    expect(listed.find((item) => item.id === siteEndpoint.id)?.active).toBe(false);
  });

  it("does nothing when no endpoint is configured, only read actions exist, or run has no workspace", async () => {
    const db = await makeDb();
    const workspace = await ensureWorkspace(db, { slug: "default", name: "Demo" });
    const service = new WebhookService({ config: testConfig(), db });
    const run = await insertAgentRunRow(db, {
      workspaceId: workspace.id,
      siteId: "site-1",
    });
    expect(
      await service.dispatchForRun({
        run,
        finalPayload: finalPayload(),
        workspaceSlug: workspace.slug,
      }),
    ).toEqual([]);

    const server = await makeServer((_req, res) => res.writeHead(200).end("ok"));
    await service.createEndpoint(workspace.id, { name: "ERP", url: server.url, secret: "secret-1234567890" });
    const readOnly = finalPayload({
      approved_actions: [
        {
          action_index: 0,
          action_type: "recheck_forecast",
          side_effect: "read",
          reason: "Check again",
          parameters: {},
        },
      ],
    });
    expect(
      await service.dispatchForRun({ run, finalPayload: readOnly, workspaceSlug: workspace.slug }),
    ).toEqual([]);
    expect(
      await service.dispatchForRun({
        run: { ...run, workspace_id: null },
        finalPayload: finalPayload(),
        workspaceSlug: workspace.slug,
      }),
    ).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  it("verifies incoming mock receiver signatures against active endpoint secrets", async () => {
    const { config, service, workspace, secret } = await setup();
    const timestamp = "1798545600";
    const body = '{"event":"action.approved"}';
    const valid = await service.verifyAgainstEndpoints(
      timestamp,
      body,
      signWebhook(secret, timestamp, body),
    );
    expect(valid.valid).toBe(true);
    expect(valid.workspaceId).toBe(workspace.id);

    const tampered = await service.verifyAgainstEndpoints(
      timestamp,
      `${body} `,
      signWebhook(secret, timestamp, body),
    );
    expect(tampered).toEqual({ valid: false, endpointId: null, workspaceId: null });
    expect(await service.verifyAgainstEndpoints(undefined, body, "sha256=x")).toEqual({
      valid: false,
      endpointId: null,
      workspaceId: null,
    });

    const stored = await service.recordMockEvent({
      workspaceId: valid.workspaceId,
      endpointId: valid.endpointId,
      idempotencyKey: "idem-1",
      headers: { "x-vayuops-timestamp": timestamp },
      body: JSON.parse(body),
      signatureValid: true,
    });
    expect(stored.signature_valid).toBe(true);
    const listed = await service.listMockEvents(workspace.id, 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ idempotency_key: "idem-1", signature_valid: true });
    expect(config.webhookSigningMasterKey).toHaveLength(32);
  });
});

