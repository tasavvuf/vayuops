import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGateway, type Gateway } from "../src/app.js";
import { testEnv } from "./helpers.js";

describe("gateway health", () => {
  let gateway: Gateway;

  beforeEach(async () => {
    gateway = await createGateway(testEnv({ AI_SERVICE_URL: "http://ai.internal:8000/" }));
  });

  afterEach(async () => {
    await gateway.close();
  });

  it("reports health without trailing slash drift", async () => {
    const res = await request(gateway.app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      service: "vayuops-gateway",
      ai_service_url: "http://ai.internal:8000",
    });
  });

  it("returns json 404 for unknown routes", async () => {
    const res = await request(gateway.app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("asks for a token before revealing whether an api route exists", async () => {
    const res = await request(gateway.app).get("/api/nope");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("unauthorized");
  });
});
