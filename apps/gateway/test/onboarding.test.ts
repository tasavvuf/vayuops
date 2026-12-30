import { createHmac } from "node:crypto";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import { verifyWebhookSignature } from "../src/services/webhook-crypto.js";
import {
  bearer,
  seedTenant,
  startHttpServer,
  testEnv,
  type ReceivedRequest,
  type TestServer,
  type TestTenant,
} from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const close = cleanup.pop();
    if (close) await close();
  }
});

type StubHandler = (req: ReceivedRequest, res: import("node:http").ServerResponse) => void;

async function setup(
  handler: StubHandler,
): Promise<{ gateway: Gateway; tenant: TestTenant; server: TestServer }> {
  const server = await startHttpServer(handler);
  cleanup.push(server.close);
  const gateway = await createGateway(
    testEnv({ AI_SERVICE_URL: server.url, BCRYPT_ROUNDS: "4" }),
  );
  cleanup.push(gateway.close);
  const tenant = await seedTenant(gateway);
  return { gateway, tenant, server };
}

function jsonReply(body: unknown, status = 200): StubHandler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
}

const SITE_BODY = {
  name: "Porbandar Jetty",
  site_type: "port",
  lat: 21.64,
  lon: 69.6,
  risk_thresholds: { wind_gust_watch_kmh: 55, wind_gust_severe_kmh: 85 },
};

describe("POST /api/sites", () => {
  it("lets operators create a site and forwards defaults", async () => {
    const { gateway, tenant, server } = await setup((req, res) => {
      const body = JSON.parse(req.body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "site-new", ...body, created_at: "2026-01-01T00:00:00Z" }));
    });

    const denied = await request(gateway.app)
      .post("/api/sites")
      .set(bearer(tenant.viewer.token))
      .send(SITE_BODY);
    expect(denied.status).toBe(403);

    const created = await request(gateway.app)
      .post("/api/sites")
      .set(bearer(tenant.operator.token))
      .send({ name: "  Porbandar Jetty  ", site_type: "port", lat: 21.64, lon: 69.6 });
    expect(created.status).toBe(201);
    expect(created.body.id).toBe("site-new");
    expect(server.requests).toHaveLength(1);
    expect(JSON.parse(server.requests[0].body)).toEqual({
      name: "Porbandar Jetty",
      site_type: "port",
      lat: 21.64,
      lon: 69.6,
      risk_thresholds: {},
    });
  });

  it("validates coordinates, thresholds, and URLs before calling the AI service", async () => {
    const { gateway, tenant, server } = await setup(jsonReply({}, 500));
    const auth = bearer(tenant.operator.token);

    const badLat = await request(gateway.app).post("/api/sites").set(auth).send({ ...SITE_BODY, lat: 95 });
    expect(badLat.status).toBe(400);
    expect(badLat.body.error).toBe("validation_error");

    const badThreshold = await request(gateway.app)
      .post("/api/sites")
      .set(auth)
      .send({ ...SITE_BODY, risk_thresholds: { wind_gust_watch_kmh: -5 } });
    expect(badThreshold.status).toBe(400);

    const badUrl = await request(gateway.app)
      .post("/api/sites")
      .set(auth)
      .send({ ...SITE_BODY, webhook_url: "ftp://example.test/hook" });
    expect(badUrl.status).toBe(400);

    const extra = await request(gateway.app)
      .post("/api/sites")
      .set(auth)
      .send({ ...SITE_BODY, unknown_field: true });
    expect(extra.status).toBe(400);
    expect(server.requests).toHaveLength(0);
  });

  it("surfaces a duplicate site name from the AI service as a conflict", async () => {
    const { gateway, tenant } = await setup(
      jsonReply({ detail: "site 'Porbandar Jetty' already exists" }, 409),
    );
    const response = await request(gateway.app)
      .post("/api/sites")
      .set(bearer(tenant.operator.token))
      .send(SITE_BODY);
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("conflict");
    expect(response.body.detail).toContain("already exists");
  });
});

describe("POST /api/admin/webhook-endpoints/:id/test", () => {
  const SECRET = "demo-webhook-secret-0123456789";

  it("sends one signed ping to the endpoint and returns delivery details", async () => {
    const receiver = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: true }));
    });
    cleanup.push(receiver.close);

    const { gateway, tenant } = await setup(jsonReply({}, 500));
    const admin = bearer(tenant.admin.token);
    const operator = bearer(tenant.operator.token);

    const created = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({ name: "Ops ERP", url: receiver.url, secret: SECRET });
    expect(created.status).toBe(201);
    const endpointId = created.body.endpoint.id as string;

    expect(
      (
        await request(gateway.app)
          .post(`/api/admin/webhook-endpoints/${endpointId}/test`)
          .set(operator)
      ).status,
    ).toBe(403);

    const ping = await request(gateway.app)
      .post(`/api/admin/webhook-endpoints/${endpointId}/test`)
      .set(admin);
    expect(ping.status).toBe(200);
    expect(ping.body).toMatchObject({
      endpoint_id: endpointId,
      endpoint_url: receiver.url,
      delivered: true,
      response_code: 200,
      error: null,
    });
    expect(ping.body.idempotency_key).toMatch(/^test-/);
    expect(typeof ping.body.latency_ms).toBe("number");

    expect(receiver.requests).toHaveLength(1);
    const received = receiver.requests[0];
    expect(received.method).toBe("POST");
    const timestamp = received.headers["x-vayuops-timestamp"] as string;
    const signature = received.headers["x-vayuops-signature"] as string;
    expect(received.headers["x-vayuops-idempotency-key"]).toBe(ping.body.idempotency_key);
    expect(verifyWebhookSignature(SECRET, timestamp, received.body, signature)).toBe(true);
    if (!verifyWebhookSignature(SECRET, timestamp, received.body, signature)) return;
    const tampered = createHmac("sha256", SECRET).update(`0${received.body}`).digest("hex");
    expect(verifyWebhookSignature(SECRET, timestamp, received.body, `sha256=${tampered}`)).toBe(false);
    const payload = JSON.parse(received.body);
    expect(payload).toMatchObject({
      event: "webhook.test",
      idempotency_key: ping.body.idempotency_key,
      endpoint_id: endpointId,
      workspace: "default",
    });
    expect(payload.message).toContain("No operator action was dispatched");
  });

  it("reports a non-2xx receiver response as a failed ping and hides unknown endpoints", async () => {
    const receiver = await startHttpServer((_req, res) => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("down");
    });
    cleanup.push(receiver.close);
    const { gateway, tenant } = await setup(jsonReply({}, 500));
    const admin = bearer(tenant.admin.token);

    const created = await request(gateway.app)
      .post("/api/admin/webhook-endpoints")
      .set(admin)
      .send({ name: "Downstream", url: receiver.url, secret: SECRET });
    const ping = await request(gateway.app)
      .post(`/api/admin/webhook-endpoints/${created.body.endpoint.id}/test`)
      .set(admin);
    expect(ping.status).toBe(200);
    expect(ping.body).toMatchObject({
      delivered: false,
      response_code: 503,
      error: "HTTP 503",
    });

    const missing = await request(gateway.app)
      .post("/api/admin/webhook-endpoints/00000000-0000-4000-8000-000000000000/test")
      .set(admin);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("endpoint_not_found");
  });
});
