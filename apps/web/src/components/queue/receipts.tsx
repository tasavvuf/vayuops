"use client";

import { CheckCircle2, Clock, ShieldAlert, ShieldCheck, Webhook } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatDateTimeUtc, formatMs } from "@/lib/format";
import { ACTION_LABELS } from "@/lib/schemas";
import type {
  ActionType,
  MockReceiverEvent,
  WebhookDeliveryResult,
  WebhookDeliveryStatus,
} from "@/lib/types";

function StatusBadge({ status }: { status: WebhookDeliveryStatus }) {
  if (status === "delivered") {
    return (
      <Badge variant="nominal">
        <CheckCircle2 className="size-3" strokeWidth={1.5} aria-hidden="true" />
        delivered
      </Badge>
    );
  }
  if (status === "failed") {
    return (
      <Badge variant="critical">
        <ShieldAlert className="size-3" strokeWidth={1.5} aria-hidden="true" />
        failed
      </Badge>
    );
  }
  return (
    <Badge variant="warning">
      <Clock className="size-3" strokeWidth={1.5} aria-hidden="true" />
      {status}
    </Badge>
  );
}

function actionLabel(actionType: string): string {
  return ACTION_LABELS[actionType as ActionType] ?? actionType.replace(/_/g, " ");
}

function mockEventSummary(event: MockReceiverEvent): { event: string; action: string | null } {
  const body = event.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { event: "payload", action: null };
  }
  const record = body as Record<string, unknown>;
  const eventName = typeof record.event === "string" ? record.event : "payload";
  const action = record.action;
  if (action && typeof action === "object" && !Array.isArray(action)) {
    const actionType = (action as Record<string, unknown>).action_type;
    if (typeof actionType === "string") {
      return { event: eventName, action: actionLabel(actionType) };
    }
  }
  return { event: eventName, action: null };
}

/**
 * Delivery receipts recorded by the gateway, plus any events the local mock
 * ERP receiver captured for the same run.
 */
export function DeliveryReceipts({
  deliveries,
  mockEvents,
  mockError = null,
  deliveriesError = null,
  loading = false,
}: {
  deliveries: readonly WebhookDeliveryResult[];
  mockEvents: readonly MockReceiverEvent[];
  mockError?: string | null;
  deliveriesError?: string | null;
  loading?: boolean;
}) {
  return (
    <div className="space-y-4">
      <div>
        <div className="mb-2 flex items-center gap-2">
          <Webhook className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
          <h3 className="label-caps">Delivery receipts</h3>
          <span className="ml-auto font-mono-data text-[11px] text-ink-faint tabular-nums">
            {deliveries.length}
          </span>
        </div>
        {deliveriesError ? (
          <p role="status" className="mb-2 text-[11px] leading-snug text-ink-muted">
            Delivery receipts unavailable: {deliveriesError}
          </p>
        ) : null}
        {loading && deliveries.length === 0 ? (
          <p className="text-[12px] text-ink-muted">Loading delivery receipts…</p>
        ) : deliveries.length === 0 ? (
          <p className="rounded-[2px] border border-dashed border-hairline px-3 py-3 text-[12px] leading-relaxed text-ink-muted">
            No webhook deliveries were recorded for this run. Either no mutating action was
            approved, or no active endpoint matched the site.
          </p>
        ) : (
          <ul className="space-y-2">
            {deliveries.map((delivery) => (
              <li
                key={delivery.id}
                className="rounded-[4px] border border-hairline bg-surface-sunken p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-data text-[10px] text-ink-faint">
                    #{delivery.action_index}
                  </span>
                  <span className="text-[13px] font-medium text-ink">
                    {actionLabel(delivery.action_type)}
                  </span>
                  {delivery.skipped ? <Badge variant="secondary">idempotent replay</Badge> : null}
                  <span className="ml-auto">
                    <StatusBadge status={delivery.status} />
                  </span>
                </div>
                <p className="mt-1.5 font-mono-data text-[11px] break-all text-ink-muted">
                  {delivery.endpoint_url}
                </p>
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 font-mono-data text-[11px] tabular-nums sm:grid-cols-4">
                  <div>
                    <dt className="label-caps text-[9px]">HTTP</dt>
                    <dd className="text-ink">{delivery.response_code ?? "—"}</dd>
                  </div>
                  <div>
                    <dt className="label-caps text-[9px]">Attempts</dt>
                    <dd className="text-ink">{delivery.attempts}</dd>
                  </div>
                  <div>
                    <dt className="label-caps text-[9px]">Latency</dt>
                    <dd className="text-ink">
                      {delivery.last_latency_ms != null ? formatMs(delivery.last_latency_ms) : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="label-caps text-[9px]">Delivered</dt>
                    <dd className="text-ink">
                      {delivery.delivered_at ? formatDateTimeUtc(delivery.delivered_at) : "—"}
                    </dd>
                  </div>
                </dl>
                <p className="mt-2 font-mono-data text-[10px] break-all text-ink-faint">
                  key {delivery.idempotency_key}
                </p>
                {delivery.last_error ? (
                  <p className="mt-1.5 text-[11px] leading-snug break-words text-critical-ink">
                    {delivery.last_error}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="label-caps">Mock ERP receiver</h3>
          <span className="ml-auto font-mono-data text-[11px] text-ink-faint tabular-nums">
            {mockEvents.length}
          </span>
        </div>
        {mockError ? (
          <p role="status" className="text-[11px] leading-snug text-ink-muted">
            Mock receiver events unavailable: {mockError}
          </p>
        ) : mockEvents.length === 0 ? (
          <p className="text-[12px] leading-relaxed text-ink-muted">
            No mock receiver events captured for this run. They appear here when a delivery
            targets the local mock receiver at <span className="font-mono-data">/api/mock-erp-webhook</span>.
          </p>
        ) : (
          <ul className="space-y-2">
            {mockEvents.map((event) => {
              const summary = mockEventSummary(event);
              return (
                <li
                  key={event.id}
                  className="rounded-[4px] border border-hairline bg-surface-sunken p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-data text-[11px] text-ink">{summary.event}</span>
                    {summary.action ? (
                      <span className="text-[12px] text-ink-muted">{summary.action}</span>
                    ) : null}
                    <span className="ml-auto">
                      {event.signature_valid ? (
                        <Badge variant="nominal">
                          <ShieldCheck className="size-3" strokeWidth={1.5} aria-hidden="true" />
                          signature valid
                        </Badge>
                      ) : (
                        <Badge variant="critical">
                          <ShieldAlert className="size-3" strokeWidth={1.5} aria-hidden="true" />
                          signature invalid
                        </Badge>
                      )}
                    </span>
                  </div>
                  <p className="mt-1 font-mono-data text-[10px] text-ink-faint tabular-nums">
                    {formatDateTimeUtc(event.received_at)}
                    {event.idempotency_key ? ` · key ${event.idempotency_key}` : ""}
                  </p>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-[11px] text-ink-muted hover:text-ink">
                      Received payload
                    </summary>
                    <pre className="scrollbar-thin mt-1.5 max-h-48 overflow-auto rounded-[2px] border border-hairline bg-surface p-2 font-mono-data text-[10px] leading-relaxed text-ink-muted">
                      {JSON.stringify(event.body, null, 2)}
                    </pre>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
