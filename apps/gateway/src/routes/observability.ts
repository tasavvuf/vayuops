import { Router } from "express";
import { authContext, requireRole } from "../auth/middleware.js";
import type { Db } from "../db.js";
import { getObservabilitySummary } from "../services/observability.js";

export function createObservabilityRouter(deps: {
  db: Db;
  now?: () => Date;
}): Router {
  const { db, now } = deps;
  const router = Router();

  router.get("/observability/summary", requireRole("viewer"), async (req, res) => {
    const auth = authContext(req);
    res.json(await getObservabilitySummary(db, auth.workspaceId, now ? now() : new Date()));
  });

  return router;
}
