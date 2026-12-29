import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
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
  env: Record<string, string> = {},
): Promise<{ gateway: Gateway; tenant: TestTenant; server: TestServer }> {
  const server = await startHttpServer(handler);
  cleanup.push(server.close);
  const gateway = await createGateway(
    testEnv({ AI_SERVICE_URL: server.url, BCRYPT_ROUNDS: "4", ...env }),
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

describe("AI proxy routes", () => {
  it("forwards site, hazard, weather, prediction and SOP reads with the caller's workspace", async () => {
    const { gateway, tenant, server } = await setup((req, res) => {
      const url = new URL(req.url, "http://stub");
      const replies: Record<string, unknown> = {
        "/sites": [{ id: "mundra", name: "Mundra Port", site_type: "port", lat: 22.8, lon: 69.7 }],
        "/hazards": [{ id: "h1", category: "storm" }],
        "/snapshots": [{ id: "w1", wind_gust_kmh: 78 }],
        "/predictions": [{ id: "p1", pytorch_score: 0.81 }],
        "/rag/documents": [{ id: "d1", title: "Cyclone SOP" }],
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(replies[url.pathname] ?? null));
    });

    const auth = bearer(tenant.viewer.token);
    expect((await request(gateway.app).get("/api/sites").set(auth)).body).toEqual([
      { id: "mundra", name: "Mundra Port", site_type: "port", lat: 22.8, lon: 69.7 },
    ]);

    const hazards = await request(gateway.app)
      .get("/api/hazards?limit=10&max_distance_km=250.5")
      .set(auth);
    expect(hazards.status).toBe(200);
    expect(hazards.body).toEqual([{ id: "h1", category: "storm" }]);

    const weather = await request(gateway.app)
      .get("/api/weather?site_id=mundra&limit=5")
      .set(auth);
    expect(weather.body).toEqual([{ id: "w1", wind_gust_kmh: 78 }]);

    const predictions = await request(gateway.app)
      .get("/api/predictions?site_id=mundra&limit=3")
      .set(auth);
    expect(predictions.body).toEqual([{ id: "p1", pytorch_score: 0.81 }]);

    const docs = await request(gateway.app).get("/api/sops?limit=20").set(auth);
    expect(docs.body).toEqual([{ id: "d1", title: "Cyclone SOP" }]);

    expect(server.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /sites",
      "GET /hazards?limit=10&max_distance_km=250.5",
      "GET /snapshots?site_id=mundra&limit=5",
      "GET /predictions?site_id=mundra&limit=3",
      "GET /rag/documents?workspace=default&limit=20",
    ]);
  });

  it("requires a token for proxy routes and validates query strings before calling upstream", async () => {
    const { gateway, tenant, server } = await setup(jsonReply([]));

    expect((await request(gateway.app).get("/api/sites")).status).toBe(401);

    const badLimit = await request(gateway.app)
      .get("/api/hazards?limit=abc")
      .set(bearer(tenant.viewer.token));
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.error).toBe("validation_error");
    expect(badLimit.body.issues[0].path).toBe("limit");

    const outOfRange = await request(gateway.app)
      .get("/api/hazards?limit=9999")
      .set(bearer(tenant.viewer.token));
    expect(outOfRange.status).toBe(400);

    const missingSite = await request(gateway.app)
      .get("/api/weather")
      .set(bearer(tenant.viewer.token));
    expect(missingSite.status).toBe(400);
    expect(server.requests).toHaveLength(0);
  });

  it("enforces operator/admin roles on ingest, seed, and predict endpoints", async () => {
    const { gateway, tenant, server } = await setup((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echoed: req.body ? JSON.parse(req.body) : null }));
    });

    const viewer = bearer(tenant.viewer.token);
    const operator = bearer(tenant.operator.token);
    const admin = bearer(tenant.admin.token);

    expect(
      (await request(gateway.app).post("/api/hazards/ingest").set(viewer).send({ limit: 25 })).status,
    ).toBe(403);
    const hazards = await request(gateway.app)
      .post("/api/hazards/ingest")
      .set(operator)
      .send({ limit: 25 });
    expect(hazards.status).toBe(200);
    expect(hazards.body.echoed).toEqual({ limit: 25 });

    const weather = await request(gateway.app)
      .post("/api/weather/ingest")
      .set(operator)
      .send({ site_ids: ["mundra"], hours: 24, past_days: 1 });
    expect(weather.status).toBe(200);
    expect(weather.body.echoed).toEqual({ site_ids: ["mundra"], hours: 24, past_days: 1 });

    expect(
      (await request(gateway.app).post("/api/weather/ingest").set(operator).send({ hours: 500 }))
        .status,
    ).toBe(400);

    const predict = await request(gateway.app)
      .post("/api/risk/predict")
      .set(operator)
      .send({ site_id: "mundra" });
    expect(predict.status).toBe(200);

    expect(
      (await request(gateway.app).post("/api/sites/seed").set(operator).send({})).status,
    ).toBe(403);
    const seed = await request(gateway.app).post("/api/sites/seed").set(admin);
    expect(seed.status).toBe(200);

    expect(server.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /ingest/hazards",
      "POST /ingest/weather",
      "POST /ml/predict",
      "POST /sites/seed",
    ]);
  });

  it("forces SOP search and listing into the caller's workspace", async () => {
    const { gateway, tenant, server } = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [] }));
    });
    const auth = bearer(tenant.viewer.token);

    const ok = await request(gateway.app)
      .post("/api/sops/search")
      .set(auth)
      .send({ query: "berth closure wind limit", limit: 3 });
    expect(ok.status).toBe(200);

    const crossWorkspace = await request(gateway.app)
      .post("/api/sops/search")
      .set(auth)
      .send({ query: "berth closure", workspace: "someone-else" });
    expect(crossWorkspace.status).toBe(400);
    expect(crossWorkspace.body.error).toBe("validation_error");

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.url).toBe("/rag/search");
    expect(JSON.parse(server.requests[0]!.body)).toEqual({
      query: "berth closure wind limit",
      mode: "hybrid",
      limit: 3,
      use_reranker: false,
      workspace: "default",
    });
  });

  it("maps upstream AI errors and unreachable AI service to clear gateway responses", async () => {
    const { gateway, tenant } = await setup((req, res) => {
      if (req.url === "/sites") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "model artifacts not loaded" }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "unknown site: ghost" }));
    });
    const auth = bearer(tenant.viewer.token);

    const unavailable = await request(gateway.app).get("/api/sites").set(auth);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({
      error: "upstream_unavailable",
      detail: "model artifacts not loaded",
    });

    const missing = await request(gateway.app).get("/api/weather?site_id=ghost").set(auth);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "not_found", detail: "unknown site: ghost" });

    const dead = await createGateway(
      testEnv({ AI_SERVICE_URL: "http://127.0.0.1:1", BCRYPT_ROUNDS: "4" }),
    );
    cleanup.push(dead.close);
    const deadTenant = await seedTenant(dead);
    const down = await request(dead.app).get("/api/sites").set(bearer(deadTenant.viewer.token));
    expect(down.status).toBe(503);
    expect(down.body.error).toBe("ai_service_unavailable");
  });
});

describe("SOP PDF upload", () => {
  it("streams the PDF to the AI service as multipart with the token workspace and title", async () => {
    const { gateway, tenant, server } = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ document: { id: "doc-1", title: "Cyclone SOP" }, chunks_created: 4 }));
    });
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");

    const res = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.operator.token))
      .field("title", "Cyclone SOP")
      .attach("file", pdf, { filename: "cyclone-sop.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      document: { id: "doc-1", title: "Cyclone SOP" },
      chunks_created: 4,
    });

    expect(server.requests).toHaveLength(1);
    const upstream = server.requests[0]!;
    expect(upstream.method).toBe("POST");
    expect(upstream.url).toBe("/rag/ingest");
    const contentType = String(upstream.headers["content-type"]);
    expect(contentType).toMatch(/^multipart\/form-data; boundary=----vayuops[0-9a-f]+$/);
    const boundary = contentType.split("boundary=")[1]!;
    expect(upstream.body).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="workspace"\r\n\r\ndefault\r\n`);
    expect(upstream.body).toContain(`Content-Disposition: form-data; name="title"\r\n\r\nCyclone SOP\r\n`);
    expect(upstream.body).toContain('name="file"; filename="cyclone-sop.pdf"');
    expect(upstream.body).toContain("Content-Type: application/pdf");
    expect(upstream.body).toContain(pdf.toString("utf8"));
    expect(upstream.body.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });

  it("rejects viewers, missing files, non-PDF parts, and wrong content types", async () => {
    const { gateway, tenant, server } = await setup(jsonReply({ ok: true }));
    const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");

    const viewer = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.viewer.token))
      .attach("file", pdf, { filename: "sop.pdf", contentType: "application/pdf" });
    expect(viewer.status).toBe(403);

    const missing = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.operator.token))
      .field("title", "No file");
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe("missing_file");

    const notPdf = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.operator.token))
      .attach("file", Buffer.from("plain text"), {
        filename: "notes.txt",
        contentType: "text/plain",
      });
    expect(notPdf.status).toBe(415);
    expect(notPdf.body.error).toBe("unsupported_media_type");

    const jsonBody = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.operator.token))
      .send({ title: "not multipart" });
    expect(jsonBody.status).toBe(415);

    expect(server.requests).toHaveLength(0);
  });

  it("returns 413 when the PDF exceeds the gateway upload limit", async () => {
    const { gateway, tenant } = await setup(jsonReply({ ok: true }), {
      GATEWAY_MAX_UPLOAD_MB: "1",
    });
    const oversized = Buffer.alloc(1024 * 1024 + 64 * 1024, 0x25);
    const res = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.operator.token))
      .attach("file", oversized, { filename: "huge.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("payload_too_large");
  });

  it("forwards upstream ingest errors such as duplicate/unsupported PDFs", async () => {
    const { gateway, tenant } = await setup((_req, res) => {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "could not extract text from PDF" }));
    });
    const res = await request(gateway.app)
      .post("/api/sops")
      .set(bearer(tenant.operator.token))
      .attach("file", Buffer.from("%PDF-1.4 broken"), {
        filename: "broken.pdf",
        contentType: "application/pdf",
      });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.detail).toBe("could not extract text from PDF");
  });
});
