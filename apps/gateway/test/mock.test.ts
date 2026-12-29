import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import { signWebhook } from "../src/services/webhook-crypto.js";
import { bearer, insertAgentRunRow, seedTenant, testEnv, type TestTenant } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

const SECRET = "whsec_mock_receiver_secret";

interface MockSetup {
  gateway: Gateway;
  tenant: TestTenant;
  baseUrl: string;
}

async function setup(): Promise<MockSetup> {
  const gateway = await createGateway(testEnv({ BCRYPT_ROUNDS: "4" }));
  const tenant = await seedTenant(gateway);
  const server = gateway.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await gateway.close();
  });
  const port = (server.address() as AddressInfo).port;
  return { gateway, tenant, baseUrl: `http://127.0.0.1:${port}` };
}

async function postWebhook(
  baseUrl: string,
  body: unknown,
  options: { secret?: string; timestamp?: string; signature?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature =
    options.signature ?? signWebhook(options.secret ?? SECRET, timestamp, raw);
  return fetch(`${baseUrl}/api/mock-erp-webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vayuops-timestamp": timestamp,
      "x-vayuops-signature": signature,
      "x-vayuops-idempotency-key": "idem-mock-1",
      ...options.headers,
    },
    body: raw,
  });
}

describe("mock ERP webhook receiver", () => {
  it("verifies a signed delivery against an active endpoint and lists it per workspace", async () => {
    const { gateway, tenant, baseUrl } = await setup();
    const endpoint = await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Local mock ERP",
      url: `${baseUrl}/api/mock-erp-webhook`,
      secret: SECRET,
    });
    const payload = {
      event: "action.approved",
      run_id: "run-1",
      action: { action_type: "flag_route_delay", parameters: { lane: "berth-4" } },
    };

    const res = await postWebhook(baseUrl, payload);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ received: true, verified: true, endpoint_id: endpoint.id });
    expect(typeof body.event_id).toBe("string");

    const listed = await request(gateway.app)
      .get("/api/mock-erp-webhook/events?limit=10")
      .set(bearer(tenant.viewer.token));
    expect(listed.status).toBe(200);
    expect(listed.body.events).toHaveLength(1);
    expect(listed.body.events[0]).toMatchObject({
      id: body.event_id,
      workspace_id: tenant.workspace.id,
      endpoint_id: endpoint.id,
      idempotency_key: "idem-mock-1",
      signature_valid: true,
      body: payload,
    });
    expect(listed.body.events[0].headers).toMatchObject({
      "content-type": "application/json",
      "x-vayuops-idempotency-key": "idem-mock-1",
    });
    expect(typeof listed.body.events[0].received_at).toBe("string");

    const other = await seedTenant(gateway, { slug: "other", name: "Other Ops" });
    const otherList = await request(gateway.app)
      .get("/api/mock-erp-webhook/events")
      .set(bearer(other.viewer.token));
    expect(otherList.body.events).toEqual([]);

    const anonymous = await request(gateway.app).get("/api/mock-erp-webhook/events");
    expect(anonymous.status).toBe(401);

    const badLimit = await request(gateway.app)
      .get("/api/mock-erp-webhook/events?limit=500")
      .set(bearer(tenant.viewer.token));
    expect(badLimit.status).toBe(400);
  });

  it("rejects invalid or missing signatures but still records the attempt", async () => {
    const { gateway, tenant, baseUrl } = await setup();
    await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Local mock ERP",
      url: `${baseUrl}/api/mock-erp-webhook`,
      secret: SECRET,
    });

    const forged = await postWebhook(baseUrl, { event: "action.approved" }, {
      signature: `sha256=${"0".repeat(64)}`,
    });
    expect(forged.status).toBe(401);
    expect(await forged.json()).toMatchObject({ error: "invalid_signature", received: true });

    const missing = await fetch(`${baseUrl}/api/mock-erp-webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "action.approved" }),
    });
    expect(missing.status).toBe(401);

    const rows = await gateway.db.all(
      "SELECT * FROM mock_receiver_events ORDER BY received_at ASC",
    );
    expect(rows).toHaveLength(2);
    expect(Number(rows[0]!.signature_valid)).toBe(0);
    expect(rows[0]!.workspace_id).toBeNull();
    expect(rows[0]!.endpoint_id).toBeNull();
    expect(JSON.parse(String(rows[0]!.body))).toEqual({ event: "action.approved" });

    // Invalid events are not attributed to the workspace.
    const listed = await request(gateway.app)
      .get("/api/mock-erp-webhook/events")
      .set(bearer(tenant.viewer.token));
    expect(listed.body.events).toEqual([]);
  });

  it("rejects inactive endpoints and malformed bodies", async () => {
    const { gateway, tenant, baseUrl } = await setup();
    const endpoint = await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Local mock ERP",
      url: `${baseUrl}/api/mock-erp-webhook`,
      secret: SECRET,
    });
    await gateway.webhooks.updateEndpoint(tenant.workspace.id, endpoint.id, { active: false });
    const inactive = await postWebhook(baseUrl, { event: "action.approved" });
    expect(inactive.status).toBe(401);

    const invalidJson = await postWebhook(baseUrl, "{not json");
    expect(invalidJson.status).toBe(400);
    expect((await invalidJson.json()).error).toBe("invalid_json");

    const arrayBody = await postWebhook(baseUrl, [1, 2, 3]);
    expect(arrayBody.status).toBe(400);
    expect((await arrayBody.json()).error).toBe("invalid_payload");

    const empty = await fetch(`${baseUrl}/api/mock-erp-webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "",
    });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe("invalid_payload");
  });

  it("delivers a real approved action through the webhook service into the receiver", async () => {
    const { gateway, tenant, baseUrl } = await setup();
    await gateway.webhooks.createEndpoint(tenant.workspace.id, {
      name: "Local mock ERP",
      url: `${baseUrl}/api/mock-erp-webhook`,
      secret: SECRET,
      site_id: "mundra",
    });
    const runId = randomUUID();
    await insertAgentRunRow(gateway.db, {
      id: runId,
      workspaceId: tenant.workspace.id,
      threadId: "thread-e2e",
      siteId: "mundra",
    });
    const results = await gateway.webhooks.dispatchForRun({
      run: {
        id: runId,
        thread_id: "thread-e2e",
        workspace_id: tenant.workspace.id,
        site_id: "mundra",
      },
      finalPayload: {
        site_name: "Mundra Port",
        severity: "high",
        summary: "Suspend berth 4 operations.",
        disposition: "approved",
        approved_actions: [
          {
            action_index: 0,
            action_type: "flag_route_delay",
            side_effect: "mutating",
            reason: "Gusts above limit",
            parameters: { lane: "berth-4", delay_hours: "6" },
          },
          {
            action_index: 1,
            action_type: "recheck_forecast",
            side_effect: "read",
            reason: "Read only",
            parameters: {},
          },
        ],
        operator_decision: { decision: "approve", reason_tag: "good", notes: null },
      },
      workspaceSlug: tenant.workspace.slug,
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: "delivered", attempts: 1, response_code: 200 });

    const listed = await request(gateway.app)
      .get("/api/mock-erp-webhook/events")
      .set(bearer(tenant.operator.token));
    expect(listed.body.events).toHaveLength(1);
    const event = listed.body.events[0];
    expect(event.signature_valid).toBe(true);
    expect(event.idempotency_key).toBe(results[0]!.idempotency_key);
    expect(event.workspace_id).toBe(tenant.workspace.id);
    expect(event.body).toMatchObject({
      event: "action.approved",
      run_id: runId,
      thread_id: "thread-e2e",
      workspace: "default",
      site_id: "mundra",
      site_name: "Mundra Port",
      severity: "high",
      disposition: "approved",
      action: {
        action_index: 0,
        action_type: "flag_route_delay",
        side_effect: "mutating",
        parameters: { lane: "berth-4", delay_hours: "6" },
      },
    });
  });
});
