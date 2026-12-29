import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { authContext } from "../auth/middleware.js";
import type { WebhookService } from "../services/webhooks.js";
import { validate, validated } from "../validation.js";

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function collectHeaders(req: Parameters<RequestHandler>[0]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [
    "content-type",
    "user-agent",
    "x-vayuops-signature",
    "x-vayuops-timestamp",
    "x-vayuops-idempotency-key",
  ]) {
    const value = headerString(req.headers[name]);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * Receives webhook deliveries for local demos and tests. The route sits in
 * front of the JSON parser because signature verification needs the exact
 * bytes that were signed. Every request that looks like JSON is stored, with
 * `signature_valid` telling the operator whether it matched an active endpoint.
 */
export function createMockReceiverHandler(deps: { webhooks: WebhookService }): RequestHandler {
  const { webhooks } = deps;
  return async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : null;
    if (!raw || raw.length === 0) {
      res.status(400).json({
        error: "invalid_payload",
        detail: "request body must be a JSON object",
      });
      return;
    }
    const rawBody = raw.toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.status(400).json({ error: "invalid_json", detail: "request body is not valid JSON" });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      res.status(400).json({
        error: "invalid_payload",
        detail: "request body must be a JSON object",
      });
      return;
    }

    const timestamp = headerString(req.headers["x-vayuops-timestamp"]);
    const signature = headerString(req.headers["x-vayuops-signature"]);
    const idempotencyKey = headerString(req.headers["x-vayuops-idempotency-key"]) ?? null;
    const match = await webhooks.verifyAgainstEndpoints(timestamp, rawBody, signature);
    const event = await webhooks.recordMockEvent({
      workspaceId: match.workspaceId,
      endpointId: match.endpointId,
      idempotencyKey,
      headers: collectHeaders(req),
      body: parsed,
      signatureValid: match.valid,
    });

    if (!match.valid) {
      res.status(401).json({
        error: "invalid_signature",
        detail: "signature does not match any active webhook endpoint",
        received: true,
        event_id: event.id,
      });
      return;
    }
    res.status(200).json({
      received: true,
      verified: true,
      event_id: event.id,
      endpoint_id: match.endpointId,
    });
  };
}

const eventsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Workspace-scoped read API for events captured by the mock receiver. */
export function createMockEventsRouter(deps: { webhooks: WebhookService }): Router {
  const { webhooks } = deps;
  const router = Router();

  router.get(
    "/mock-erp-webhook/events",
    validate({ query: eventsQuery }),
    async (req, res) => {
      const auth = authContext(req);
      const { limit } = validated<undefined, z.infer<typeof eventsQuery>>(req).query;
      res.json({ events: await webhooks.listMockEvents(auth.workspaceId, limit) });
    },
  );

  return router;
}
