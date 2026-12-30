import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseJson, toIso, toNumber, type Db } from "../db.js";
import type { GatewayConfig } from "../config.js";
import {
  computeIdempotencyKey,
  decryptSecret,
  encryptSecret,
  signWebhook,
  verifyWebhookSignature,
} from "./webhook-crypto.js";

export type DeliveryStatus = "pending" | "delivered" | "failed" | "retrying";

export interface WebhookEndpointRow {
  id: string;
  workspace_id: string;
  site_id: string | null;
  name: string;
  url: string;
  secret_encrypted: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PublicWebhookEndpoint {
  id: string;
  workspace_id: string;
  site_id: string | null;
  name: string;
  url: string;
  has_secret: true;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface WebhookDeliveryRow {
  id: string;
  idempotency_key: string;
  agent_run_id: string | null;
  endpoint_id: string | null;
  endpoint_url: string;
  payload: Record<string, unknown>;
  hmac_signature: string | null;
  status: DeliveryStatus;
  attempts: number;
  last_error: string | null;
  last_latency_ms: number | null;
  response_code: number | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DispatchResult {
  id: string;
  idempotency_key: string;
  action_index: number;
  action_type: string;
  endpoint_url: string;
  status: DeliveryStatus;
  attempts: number;
  response_code: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  delivered_at: string | null;
  skipped: boolean;
}

export interface WebhookTestPingResult {
  endpoint_id: string;
  endpoint_url: string;
  idempotency_key: string;
  delivered: boolean;
  response_code: number | null;
  latency_ms: number;
  error: string | null;
  sent_at: string;
}

export interface MockReceiverEvent {
  id: string;
  workspace_id: string | null;
  endpoint_id: string | null;
  idempotency_key: string | null;
  headers: Record<string, string>;
  body: unknown;
  signature_valid: boolean;
  received_at: string;
}

export interface CreateEndpointInput {
  name: string;
  url: string;
  secret: string;
  site_id?: string | null;
}

export interface UpdateEndpointInput {
  name?: string;
  url?: string;
  secret?: string;
  site_id?: string | null;
  active?: boolean;
}

export interface DispatchRun {
  id: string;
  thread_id: string;
  workspace_id: string | null;
  site_id: string | null;
}

export interface DispatchFinalPayload {
  site_name?: unknown;
  severity?: unknown;
  summary?: unknown;
  disposition?: unknown;
  approved_actions?: unknown;
  operator_decision?: unknown;
}

interface ApprovedAction {
  action_index: number;
  action_type: string;
  side_effect?: string;
  reason?: string;
  parameters?: Record<string, unknown>;
}

function mapEndpoint(row: Record<string, unknown>): WebhookEndpointRow {
  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    site_id: row.site_id === null || row.site_id === undefined ? null : String(row.site_id),
    name: String(row.name),
    url: String(row.url),
    secret_encrypted: String(row.secret_encrypted),
    active: toNumber(row.active, 0) === 1 || row.active === true,
    created_at: toIso(row.created_at) ?? "",
    updated_at: toIso(row.updated_at) ?? "",
  };
}

export function toPublicEndpoint(endpoint: WebhookEndpointRow): PublicWebhookEndpoint {
  return {
    id: endpoint.id,
    workspace_id: endpoint.workspace_id,
    site_id: endpoint.site_id,
    name: endpoint.name,
    url: endpoint.url,
    has_secret: true,
    active: endpoint.active,
    created_at: endpoint.created_at,
    updated_at: endpoint.updated_at,
  };
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function mapDelivery(row: Record<string, unknown>): WebhookDeliveryRow {
  return {
    id: String(row.id),
    idempotency_key: String(row.idempotency_key),
    agent_run_id: nullableString(row.agent_run_id),
    endpoint_id: nullableString(row.endpoint_id),
    endpoint_url: String(row.endpoint_url),
    payload: parseJson<Record<string, unknown>>(row.payload, {}),
    hmac_signature: nullableString(row.hmac_signature),
    status: String(row.status) as DeliveryStatus,
    attempts: toNumber(row.attempts),
    last_error: nullableString(row.last_error),
    last_latency_ms: row.last_latency_ms === null ? null : toNumber(row.last_latency_ms),
    response_code: row.response_code === null ? null : toNumber(row.response_code),
    delivered_at: toIso(row.delivered_at),
    created_at: toIso(row.created_at) ?? "",
    updated_at: toIso(row.updated_at) ?? "",
  };
}

function mapMockEvent(row: Record<string, unknown>): MockReceiverEvent {
  return {
    id: String(row.id),
    workspace_id: nullableString(row.workspace_id),
    endpoint_id: nullableString(row.endpoint_id),
    idempotency_key: nullableString(row.idempotency_key),
    headers: parseJson<Record<string, string>>(row.headers, {}),
    body: parseJson<unknown>(row.body, null),
    signature_valid: toNumber(row.signature_valid, 0) === 1 || row.signature_valid === true,
    received_at: toIso(row.received_at) ?? "",
  };
}

function approvedActionsFrom(payload: DispatchFinalPayload): ApprovedAction[] {
  const raw = Array.isArray(payload.approved_actions) ? payload.approved_actions : [];
  const actions: ApprovedAction[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.side_effect !== "mutating") continue;
    const actionIndex = Number(record.action_index);
    const actionType = String(record.action_type ?? "");
    if (!Number.isInteger(actionIndex) || !actionType) continue;
    actions.push({
      action_index: actionIndex,
      action_type: actionType,
      side_effect: "mutating",
      reason: typeof record.reason === "string" ? record.reason : undefined,
      parameters:
        record.parameters && typeof record.parameters === "object"
          ? (record.parameters as Record<string, unknown>)
          : {},
    });
  }
  return actions;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, " ").slice(0, 500);
}

export class WebhookService {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;

  constructor(
    private readonly deps: {
      config: GatewayConfig;
      db: Db;
      fetchImpl?: typeof fetch;
      sleep?: (ms: number) => Promise<void>;
      now?: () => Date;
    },
  ) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => new Date());
  }

  private get db(): Db {
    return this.deps.db;
  }

  // -- Endpoint management --------------------------------------------------

  async listEndpoints(workspaceId: string): Promise<PublicWebhookEndpoint[]> {
    const rows = await this.db.all(
      "SELECT * FROM webhook_endpoints WHERE workspace_id = ? ORDER BY created_at ASC",
      [workspaceId],
    );
    return rows.map((row) => toPublicEndpoint(mapEndpoint(row)));
  }

  async getEndpointRow(workspaceId: string, id: string): Promise<WebhookEndpointRow | null> {
    const row = await this.db.get(
      "SELECT * FROM webhook_endpoints WHERE id = ? AND workspace_id = ?",
      [id, workspaceId],
    );
    return row ? mapEndpoint(row) : null;
  }

  async createEndpoint(
    workspaceId: string,
    input: CreateEndpointInput,
  ): Promise<PublicWebhookEndpoint> {
    const now = this.now().toISOString();
    const id = randomUUID();
    await this.db.run(
      `INSERT INTO webhook_endpoints
         (id, workspace_id, site_id, name, url, secret_encrypted, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        workspaceId,
        input.site_id ?? null,
        input.name,
        input.url,
        encryptSecret(input.secret, this.deps.config.webhookSigningMasterKey),
        true,
        now,
        now,
      ],
    );
    const created = await this.getEndpointRow(workspaceId, id);
    if (!created) throw new Error("webhook endpoint insert did not return a row");
    return toPublicEndpoint(created);
  }

  async updateEndpoint(
    workspaceId: string,
    id: string,
    patch: UpdateEndpointInput,
  ): Promise<PublicWebhookEndpoint | null> {
    const existing = await this.getEndpointRow(workspaceId, id);
    if (!existing) return null;
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      sets.push("name = ?");
      params.push(patch.name);
    }
    if (patch.url !== undefined) {
      sets.push("url = ?");
      params.push(patch.url);
    }
    if (patch.site_id !== undefined) {
      sets.push("site_id = ?");
      params.push(patch.site_id);
    }
    if (patch.active !== undefined) {
      sets.push("active = ?");
      params.push(patch.active);
    }
    if (patch.secret !== undefined) {
      sets.push("secret_encrypted = ?");
      params.push(encryptSecret(patch.secret, this.deps.config.webhookSigningMasterKey));
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      params.push(this.now().toISOString(), id, workspaceId);
      await this.db.run(
        `UPDATE webhook_endpoints SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ?`,
        params,
      );
    }
    const updated = await this.getEndpointRow(workspaceId, id);
    return updated ? toPublicEndpoint(updated) : null;
  }

  async deleteEndpoint(workspaceId: string, id: string): Promise<boolean> {
    const changed = await this.db.run(
      "DELETE FROM webhook_endpoints WHERE id = ? AND workspace_id = ?",
      [id, workspaceId],
    );
    return changed > 0;
  }

  /** Prefer an active site-bound endpoint, then the workspace default endpoint. */
  async resolveEndpoint(
    workspaceId: string,
    siteId: string | null,
  ): Promise<WebhookEndpointRow | null> {
    const rows = await this.db.all(
      `SELECT * FROM webhook_endpoints
       WHERE workspace_id = ? AND active = ?
       ORDER BY updated_at DESC`,
      [workspaceId, true],
    );
    const active = rows.map(mapEndpoint);
    if (siteId) {
      const siteSpecific = active.find((endpoint) => endpoint.site_id === siteId);
      if (siteSpecific) return siteSpecific;
    }
    return active.find((endpoint) => endpoint.site_id === null) ?? null;
  }

  // -- Delivery dispatch ----------------------------------------------------

  async getDeliveryByKey(idempotencyKey: string): Promise<WebhookDeliveryRow | null> {
    const row = await this.db.get("SELECT * FROM webhook_deliveries WHERE idempotency_key = ?", [
      idempotencyKey,
    ]);
    return row ? mapDelivery(row) : null;
  }

  async listDeliveriesForRun(runId: string): Promise<WebhookDeliveryRow[]> {
    const rows = await this.db.all(
      "SELECT * FROM webhook_deliveries WHERE agent_run_id = ? ORDER BY created_at ASC",
      [runId],
    );
    return rows.map(mapDelivery);
  }

  async dispatchForRun(input: {
    run: DispatchRun;
    finalPayload: DispatchFinalPayload;
    workspaceSlug: string;
  }): Promise<DispatchResult[]> {
    const { run, finalPayload, workspaceSlug } = input;
    const actions = approvedActionsFrom(finalPayload);
    if (actions.length === 0 || !run.workspace_id) return [];
    const endpoint = await this.resolveEndpoint(run.workspace_id, run.site_id);
    if (!endpoint) return [];
    let secret: string;
    try {
      secret = decryptSecret(endpoint.secret_encrypted, this.deps.config.webhookSigningMasterKey);
    } catch (error) {
      console.error(
        `[gateway] webhook secret for endpoint ${endpoint.id} could not be decrypted`,
        error,
      );
      return [];
    }

    const results: DispatchResult[] = [];
    for (const action of actions) {
      const idempotencyKey = computeIdempotencyKey(
        run.id,
        action.action_index,
        action.action_type,
      );
      let delivery = await this.getDeliveryByKey(idempotencyKey);
      if (delivery && delivery.status === "delivered") {
        results.push(this.dispatchResult(delivery, action, endpoint.url, true));
        continue;
      }

      let bodyString: string;
      if (!delivery) {
        const id = randomUUID();
        const now = this.now().toISOString();
        const body = {
          delivery_id: id,
          idempotency_key: idempotencyKey,
          event: "action.approved",
          run_id: run.id,
          thread_id: run.thread_id,
          workspace: workspaceSlug,
          site_id: run.site_id,
          site_name: finalPayload.site_name ?? null,
          severity: finalPayload.severity ?? null,
          summary: finalPayload.summary ?? null,
          disposition: finalPayload.disposition ?? null,
          action: {
            action_index: action.action_index,
            action_type: action.action_type,
            side_effect: "mutating",
            reason: action.reason ?? "",
            parameters: action.parameters ?? {},
          },
          operator_decision: finalPayload.operator_decision ?? null,
          approved_at: now,
        };
        bodyString = JSON.stringify(body);
        await this.db.run(
          `INSERT INTO webhook_deliveries
             (id, idempotency_key, agent_run_id, endpoint_id, endpoint_url, payload, status,
              attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            id,
            idempotencyKey,
            run.id,
            endpoint.id,
            endpoint.url,
            bodyString,
            "pending",
            0,
            now,
            now,
          ],
        );
        delivery = await this.getDeliveryByKey(idempotencyKey);
        if (!delivery) throw new Error("webhook delivery row could not be created");
      } else {
        // Reuse the stored body so a retried delivery keeps the same payload.
        bodyString = JSON.stringify(delivery.payload);
      }

      const finished = await this.deliver(delivery, endpoint, secret, bodyString);
      results.push(this.dispatchResult(finished, action, endpoint.url, false));
    }
    return results;
  }

  private dispatchResult(
    delivery: WebhookDeliveryRow,
    action: ApprovedAction,
    endpointUrl: string,
    skipped: boolean,
  ): DispatchResult {
    return {
      id: delivery.id,
      idempotency_key: delivery.idempotency_key,
      action_index: action.action_index,
      action_type: action.action_type,
      endpoint_url: endpointUrl,
      status: delivery.status,
      attempts: delivery.attempts,
      response_code: delivery.response_code,
      last_latency_ms: delivery.last_latency_ms,
      last_error: delivery.last_error,
      delivered_at: delivery.delivered_at,
      skipped,
    };
  }

  private async deliver(
    initial: WebhookDeliveryRow,
    endpoint: WebhookEndpointRow,
    secret: string,
    bodyString: string,
  ): Promise<WebhookDeliveryRow> {
    const { webhookTimeoutMs, webhookMaxAttempts, webhookBackoffBaseMs, webhookBackoffMaxMs } =
      this.deps.config;
    let delivery = initial;

    for (let attempt = 1; attempt <= webhookMaxAttempts; attempt += 1) {
      const timestamp = String(Math.floor(this.now().getTime() / 1000));
      const signature = signWebhook(secret, timestamp, bodyString);
      const started = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), webhookTimeoutMs);
      let responseCode: number | null = null;
      let latencyMs = 0;
      let failure: string | null = null;
      let retryable = true;

      try {
        const response = await this.fetchImpl(endpoint.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "VayuOps-Webhook/0.4",
            "x-vayuops-signature": signature,
            "x-vayuops-timestamp": timestamp,
            "x-vayuops-idempotency-key": delivery.idempotency_key,
          },
          body: bodyString,
          signal: controller.signal,
        });
        latencyMs = Math.max(0, Math.round(performance.now() - started));
        responseCode = response.status;
        // Drain the body so the socket can be reused; the mock endpoint never needs it.
        await response.arrayBuffer().catch(() => undefined);
        if (response.ok) {
          const updated: WebhookDeliveryRow = {
            ...delivery,
            status: "delivered",
            attempts: delivery.attempts + 1,
            hmac_signature: signature,
            last_error: null,
            last_latency_ms: latencyMs,
            response_code: responseCode,
            delivered_at: this.now().toISOString(),
            updated_at: this.now().toISOString(),
          };
          await this.persistDelivery(updated);
          return updated;
        }
        failure = `HTTP ${response.status}`;
        retryable =
          response.status === 408 ||
          response.status === 425 ||
          response.status === 429 ||
          response.status >= 500;
      } catch (error) {
        latencyMs = Math.max(0, Math.round(performance.now() - started));
        const name = (error as { name?: string } | null)?.name;
        failure = name === "AbortError" || name === "TimeoutError" ? `timeout after ${webhookTimeoutMs} ms` : errorText(error);
        retryable = true;
      } finally {
        clearTimeout(timer);
      }

      const exhausted = attempt >= webhookMaxAttempts || !retryable;
      delivery = {
        ...delivery,
        status: exhausted ? "failed" : "retrying",
        attempts: delivery.attempts + 1,
        hmac_signature: signature,
        last_error: failure,
        last_latency_ms: latencyMs,
        response_code: responseCode,
        updated_at: this.now().toISOString(),
      };
      await this.persistDelivery(delivery);
      if (exhausted) return delivery;

      const backoff = Math.min(webhookBackoffMaxMs, webhookBackoffBaseMs * 2 ** (attempt - 1));
      if (backoff > 0) await this.sleep(backoff);
    }
    return delivery;
  }

  private async persistDelivery(delivery: WebhookDeliveryRow): Promise<void> {
    await this.db.run(
      `UPDATE webhook_deliveries
       SET status = ?, attempts = ?, last_error = ?, last_latency_ms = ?, response_code = ?,
           hmac_signature = ?, delivered_at = ?, updated_at = ?
       WHERE id = ?`,
      [
        delivery.status,
        delivery.attempts,
        delivery.last_error,
        delivery.last_latency_ms,
        delivery.response_code,
        delivery.hmac_signature,
        delivery.delivered_at,
        delivery.updated_at,
        delivery.id,
      ],
    );
  }

  // -- Signed test ping ------------------------------------------------------

  /**
   * Deliver one signed `webhook.test` event to a stored endpoint without
   * recording a webhook_deliveries row. Used by onboarding to verify the URL
   * and secret before live approvals depend on them.
   */
  async sendTestPing(input: {
    workspaceId: string;
    workspaceSlug: string;
    endpointId: string;
  }): Promise<WebhookTestPingResult | null> {
    const endpoint = await this.getEndpointRow(input.workspaceId, input.endpointId);
    if (!endpoint) return null;
    let secret: string;
    try {
      secret = decryptSecret(endpoint.secret_encrypted, this.deps.config.webhookSigningMasterKey);
    } catch (error) {
      throw new Error("stored webhook secret could not be decrypted", { cause: error });
    }
    const id = randomUUID();
    const idempotencyKey = `test-${id}`;
    const sentAt = this.now().toISOString();
    const timestamp = String(Math.floor(this.now().getTime() / 1000));
    const bodyString = JSON.stringify({
      delivery_id: id,
      idempotency_key: idempotencyKey,
      event: "webhook.test",
      workspace: input.workspaceSlug,
      endpoint_id: endpoint.id,
      endpoint_name: endpoint.name,
      site_id: endpoint.site_id,
      sent_at: sentAt,
      message: "VayuOps signed test ping. No operator action was dispatched.",
    });
    const signature = signWebhook(secret, timestamp, bodyString);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.config.webhookTimeoutMs);
    const started = performance.now();
    let responseCode: number | null = null;
    let delivered = false;
    let error: string | null = null;
    try {
      const response = await this.fetchImpl(endpoint.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "VayuOps-Webhook/0.4",
          "x-vayuops-signature": signature,
          "x-vayuops-timestamp": timestamp,
          "x-vayuops-idempotency-key": idempotencyKey,
        },
        body: bodyString,
        signal: controller.signal,
      });
      await response.arrayBuffer().catch(() => undefined);
      responseCode = response.status;
      delivered = response.ok;
      if (!response.ok) error = `HTTP ${response.status}`;
    } catch (caught) {
      const name = (caught as { name?: string } | null)?.name;
      error =
        name === "AbortError" || name === "TimeoutError"
          ? `timeout after ${this.deps.config.webhookTimeoutMs} ms`
          : errorText(caught);
    } finally {
      clearTimeout(timer);
    }
    return {
      endpoint_id: endpoint.id,
      endpoint_url: endpoint.url,
      idempotency_key: idempotencyKey,
      delivered,
      response_code: responseCode,
      latency_ms: Math.max(0, Math.round(performance.now() - started)),
      error,
      sent_at: sentAt,
    };
  }

  // -- Mock receiver --------------------------------------------------------

  async verifyAgainstEndpoints(
    timestamp: string | undefined,
    rawBody: string,
    signature: string | undefined,
  ): Promise<{ valid: boolean; endpointId: string | null; workspaceId: string | null }> {
    if (!timestamp || !signature) {
      return { valid: false, endpointId: null, workspaceId: null };
    }
    const rows = await this.db.all(
      "SELECT * FROM webhook_endpoints WHERE active = ? ORDER BY created_at ASC",
      [true],
    );
    for (const row of rows) {
      const endpoint = mapEndpoint(row);
      try {
        const secret = decryptSecret(
          endpoint.secret_encrypted,
          this.deps.config.webhookSigningMasterKey,
        );
        if (verifyWebhookSignature(secret, timestamp, rawBody, signature)) {
          return { valid: true, endpointId: endpoint.id, workspaceId: endpoint.workspace_id };
        }
      } catch {
        // A key from a rotated master key cannot verify anything; keep trying others.
      }
    }
    return { valid: false, endpointId: null, workspaceId: null };
  }

  async recordMockEvent(input: {
    workspaceId: string | null;
    endpointId: string | null;
    idempotencyKey: string | null;
    headers: Record<string, string>;
    body: unknown;
    signatureValid: boolean;
  }): Promise<MockReceiverEvent> {
    const id = randomUUID();
    const receivedAt = this.now().toISOString();
    await this.db.run(
      `INSERT INTO mock_receiver_events
         (id, workspace_id, endpoint_id, idempotency_key, headers, body, signature_valid, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.workspaceId,
        input.endpointId,
        input.idempotencyKey,
        JSON.stringify(input.headers),
        JSON.stringify(input.body ?? null),
        input.signatureValid,
        receivedAt,
      ],
    );
    const row = await this.db.get("SELECT * FROM mock_receiver_events WHERE id = ?", [id]);
    if (!row) throw new Error("mock receiver event insert did not return a row");
    return mapMockEvent(row);
  }

  async listMockEvents(workspaceId: string, limit: number): Promise<MockReceiverEvent[]> {
    const rows = await this.db.all(
      `SELECT * FROM mock_receiver_events
       WHERE workspace_id = ?
       ORDER BY received_at DESC
       LIMIT ?`,
      [workspaceId, limit],
    );
    return rows.map(mapMockEvent);
  }
}
