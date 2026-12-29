import cors from "cors";
import express, { type Express } from "express";
import { authenticate } from "./auth/middleware.js";
import { loadConfig, type GatewayConfig } from "./config.js";
import { openDatabase, type Db } from "./db.js";
import { errorHandler, notFoundHandler } from "./errors.js";
import { createAdminRouter } from "./routes/admin.js";
import { createAuthRouter } from "./routes/auth.js";
import { createMockEventsRouter, createMockReceiverHandler } from "./routes/mock.js";
import { createObservabilityRouter } from "./routes/observability.js";
import { createProxyRouter } from "./routes/proxy.js";
import { createRunsRouter } from "./routes/runs.js";
import { AiServiceClient } from "./services/ai-client.js";
import { RunService } from "./services/runs.js";
import { WebhookService } from "./services/webhooks.js";

export interface GatewayOverrides {
  fetchImpl?: typeof fetch;
  ai?: AiServiceClient;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface Gateway {
  app: Express;
  config: GatewayConfig;
  db: Db;
  ai: AiServiceClient;
  runs: RunService;
  webhooks: WebhookService;
  close: () => Promise<void>;
}

export async function createGateway(
  env: NodeJS.ProcessEnv = process.env,
  overrides: GatewayOverrides = {},
): Promise<Gateway> {
  const config = loadConfig(env);
  const db = await openDatabase(config);
  const ai =
    overrides.ai ??
    new AiServiceClient({ baseUrl: config.aiServiceUrl, fetchImpl: overrides.fetchImpl });
  const webhooks = new WebhookService({
    config,
    db,
    fetchImpl: overrides.fetchImpl,
    sleep: overrides.sleep,
    now: overrides.now,
  });
  const runs = new RunService({ config, db, ai, now: overrides.now });

  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: config.webOrigin, credentials: true }));

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "vayuops-gateway",
      ai_service_url: config.aiServiceUrl,
    });
  });

  app.get("/", (_req, res) => {
    res.json({
      service: "vayuops-gateway",
      version: "0.4.0",
      endpoints: [
        "/health",
        "/api/auth/login",
        "/api/auth/me",
        "/api/sites",
        "/api/hazards",
        "/api/weather",
        "/api/predictions",
        "/api/risk/predict",
        "/api/sops",
        "/api/runs",
        "/api/runs/:id/decision",
        "/api/runs/:id/deliveries",
        "/api/admin/workspace",
        "/api/admin/users",
        "/api/admin/webhook-endpoints",
        "/api/admin/feedback/export",
        "/api/mock-erp-webhook",
        "/api/mock-erp-webhook/events",
        "/api/observability/summary",
      ],
    });
  });

  // Webhook receiver: raw body must reach the handler untouched so the HMAC
  // signature can be checked. It is unauthenticated and sits before JSON parsing.
  app.post(
    "/api/mock-erp-webhook",
    express.raw({ type: () => true, limit: "1mb" }),
    createMockReceiverHandler({ webhooks }),
  );

  app.use(express.json({ limit: "1mb" }));
  app.use("/api/auth", createAuthRouter({ config, db }));

  // Everything under /api (except auth) needs a valid bearer token.
  app.use("/api", (req, res, next) => {
    if (req.path.startsWith("/auth/") || req.path === "/auth") {
      next();
      return;
    }
    authenticate(config, db)(req, res, next);
  });

  app.use("/api", createProxyRouter({ ai, config }));
  app.use("/api", createRunsRouter({ config, db, ai, runs, webhooks }));
  app.use("/api", createAdminRouter({ config, db, webhooks }));
  app.use("/api", createMockEventsRouter({ webhooks }));
  app.use("/api", createObservabilityRouter({ db, now: overrides.now }));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return {
    app,
    config,
    db,
    ai,
    runs,
    webhooks,
    close: async () => {
      await db.close();
    },
  };
}
