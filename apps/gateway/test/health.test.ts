import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("gateway skeleton", () => {
  const app = createApp({ AI_SERVICE_URL: "http://ai.internal:8000/" });

  it("reports health without trailing slash drift", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      service: "vayuops-gateway",
      ai_service_url: "http://ai.internal:8000",
    });
  });

  it("returns json 404 for unknown routes", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });
});
