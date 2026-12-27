import cors from "cors";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { loadConfig } from "./config.js";

export function createApp(env: NodeJS.ProcessEnv = process.env): Express {
  const config = loadConfig(env);
  const app = express();

  app.disable("x-powered-by");
  app.use(cors({ origin: config.webOrigin, credentials: true }));
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "vayuops-gateway",
      ai_service_url: config.aiServiceUrl,
    });
  });

  app.get("/", (_req: Request, res: Response) => {
    res.json({
      service: "vayuops-gateway",
      version: "0.1.0",
      endpoints: ["/health"],
    });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not_found" });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : "unexpected error";
    res.status(500).json({ error: "internal_error", message });
  });

  return app;
}
