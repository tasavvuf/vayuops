"use client";

import { useId, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Send,
  ShieldAlert,
  ShieldCheck,
  Webhook,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { formatDateTimeUtc, formatMs } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { defaultEndpointName, generateWebhookSecret } from "@/lib/onboarding";
import { createEndpointSchema, fieldErrors } from "@/lib/schemas";
import type {
  MockReceiverEvent,
  Site,
  WebhookEndpoint,
  WebhookTestPingResult,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export interface WebhookSetupProps {
  canAdmin: boolean;
  site: Site | null;
  onEndpointRegistered: (endpoint: WebhookEndpoint) => void;
  onTestPingCompleted: (result: WebhookTestPingResult) => void;
}

/** Step 2 panel: register a webhook endpoint and send an HMAC-signed test ping. */
export function WebhookSetup({
  canAdmin,
  site,
  onEndpointRegistered,
  onTestPingCompleted,
}: WebhookSetupProps) {
  const nameId = useId();
  const urlId = useId();
  const secretId = useId();
  const mockSwitchId = useId();

  const [useMock, setUseMock] = useState(true);
  const [name, setName] = useState(() => defaultEndpointName(site));
  const [nameTouched, setNameTouched] = useState(false);
  const [customUrl, setCustomUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [endpoint, setEndpoint] = useState<WebhookEndpoint | null>(null);

  const [testing, setTesting] = useState(false);
  const [pingResult, setPingResult] = useState<WebhookTestPingResult | null>(null);
  const [mockReceipt, setMockReceipt] = useState<MockReceiverEvent | null>(null);
  const [mockLookupNote, setMockLookupNote] = useState<string | null>(null);

  const mockUrl = gateway.mockReceiverUrl();
  const effectiveUrl = useMock ? mockUrl : customUrl;
  const effectiveName = nameTouched ? name : defaultEndpointName(site);

  const handleGenerateSecret = () => {
    setSecret(generateWebhookSecret());
    if (errors.secret) {
      setErrors((current) => {
        const copy = { ...current };
        delete copy.secret;
        return copy;
      });
    }
  };

  const resetEndpoint = () => {
    setEndpoint(null);
    setPingResult(null);
    setMockReceipt(null);
    setMockLookupNote(null);
    setFormError(null);
  };

  const onRegister = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canAdmin || saving) return;

    const parsed = createEndpointSchema.safeParse({
      name: effectiveName,
      url: effectiveUrl,
      secret,
      site_id: site?.id ?? null,
    });

    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error));
      setFormError(null);
      return;
    }

    setErrors({});
    setFormError(null);
    setSaving(true);
    try {
      const response = await gateway.createWebhookEndpoint({
        name: parsed.data.name,
        url: parsed.data.url,
        secret: parsed.data.secret,
        site_id: parsed.data.site_id ?? null,
      });
      setEndpoint(response.endpoint);
      setSecret("");
      setPingResult(null);
      setMockReceipt(null);
      setMockLookupNote(null);
      toast.success(`Registered "${response.endpoint.name}"`);
      onEndpointRegistered(response.endpoint);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const onSendPing = async () => {
    if (!canAdmin || !endpoint || testing) return;
    setTesting(true);
    setFormError(null);
    setMockReceipt(null);
    setMockLookupNote(null);
    try {
      const result = await gateway.testWebhookEndpoint(endpoint.id);
      setPingResult(result);
      onTestPingCompleted(result);
      if (result.delivered) {
        toast.success("Signed test ping delivered", {
          description: `HTTP ${result.response_code ?? "—"} · ${formatMs(result.latency_ms)}`,
        });
      } else {
        toast.warning("Test ping failed", {
          description: result.error ?? `HTTP ${result.response_code ?? "no response"}`,
        });
      }

      if (useMock || result.endpoint_url.includes("/api/mock-erp-webhook")) {
        try {
          const mockResponse = await gateway.listMockEvents(10);
          const match = mockResponse.events.find(
            (item) => item.idempotency_key === result.idempotency_key,
          );
          if (match) {
            setMockReceipt(match);
          } else {
            setMockLookupNote("No matching event found in the latest 10 mock receiver records.");
          }
        } catch (err) {
          setMockLookupNote(`Could not check mock receiver: ${errorMessage(err)}`);
        }
      }
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setTesting(false);
    }
  };

  return (
    <section
      aria-label="Webhook endpoint"
      className="flex min-w-0 flex-col rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Webhook className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Webhook endpoint</h2>
        {site ? (
          <Badge variant="secondary" className="ml-auto">
            scoped to {site.name}
          </Badge>
        ) : (
          <span className="ml-auto font-mono-data text-[10px] text-ink-faint">workspace-wide</span>
        )}
      </header>

      <div className="space-y-4 px-3.5 py-3.5">
        {!canAdmin ? (
          <p className="rounded-[2px] border border-hairline bg-surface-sunken px-3 py-2 text-[12px] leading-relaxed text-ink-muted">
            Admin role is required to register webhook endpoints and send signed test pings. Ask a
            workspace admin or sign in with the seeded admin account to complete this step.
          </p>
        ) : null}

        {!endpoint ? (
          <form onSubmit={onRegister} noValidate className="space-y-3.5">
            <div className="flex items-start justify-between gap-3 rounded-[4px] border border-hairline bg-surface-sunken px-3 py-2.5">
              <div className="min-w-0">
                <Label htmlFor={mockSwitchId} className="text-[13px] font-medium text-ink">
                  Use built-in mock ERP receiver
                </Label>
                <p className="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
                  Targets the gateway receiver at{" "}
                  <span className="font-mono-data text-ink">/api/mock-erp-webhook</span>, which
                  verifies HMAC-SHA256 signatures and logs received payloads.
                </p>
              </div>
              <Switch
                id={mockSwitchId}
                checked={useMock}
                onCheckedChange={(checked) => {
                  setUseMock(checked);
                  if (errors.url) {
                    setErrors((current) => {
                      const copy = { ...current };
                      delete copy.url;
                      return copy;
                    });
                  }
                }}
                disabled={!canAdmin || saving}
                className="mt-0.5"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={nameId} className="text-[12px] text-ink-muted">
                Endpoint name
              </Label>
              <Input
                id={nameId}
                autoComplete="off"
                value={effectiveName}
                onChange={(event) => {
                  setNameTouched(true);
                  setName(event.target.value);
                  if (errors.name) {
                    setErrors((current) => {
                      const copy = { ...current };
                      delete copy.name;
                      return copy;
                    });
                  }
                }}
                disabled={!canAdmin || saving}
                maxLength={120}
                placeholder="Ops webhook"
                aria-invalid={Boolean(errors.name)}
                className={cn(errors.name && "border-critical/60")}
              />
              {errors.name ? (
                <p className="text-[11px] text-critical-ink">{errors.name}</p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={urlId} className="text-[12px] text-ink-muted">
                Target URL
              </Label>
              <Input
                id={urlId}
                type="url"
                autoComplete="off"
                value={effectiveUrl}
                readOnly={useMock}
                onChange={(event) => {
                  setCustomUrl(event.target.value);
                  if (errors.url) {
                    setErrors((current) => {
                      const copy = { ...current };
                      delete copy.url;
                      return copy;
                    });
                  }
                }}
                disabled={!canAdmin || saving}
                placeholder="https://erp.example.com/webhooks/vayuops"
                aria-invalid={Boolean(errors.url)}
                className={cn(
                  "font-mono-data text-[12px]",
                  useMock && "text-ink-muted",
                  errors.url && "border-critical/60",
                )}
              />
              {errors.url ? (
                <p className="text-[11px] text-critical-ink">{errors.url}</p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={secretId} className="text-[12px] text-ink-muted">
                  HMAC signing secret
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={handleGenerateSecret}
                  disabled={!canAdmin || saving}
                  className="text-ink-muted"
                >
                  <KeyRound className="size-3" strokeWidth={1.5} aria-hidden="true" />
                  Generate
                </Button>
              </div>
              <Input
                id={secretId}
                type="password"
                autoComplete="new-password"
                value={secret}
                onChange={(event) => {
                  setSecret(event.target.value);
                  if (errors.secret) {
                    setErrors((current) => {
                      const copy = { ...current };
                      delete copy.secret;
                      return copy;
                    });
                  }
                }}
                disabled={!canAdmin || saving}
                placeholder="At least 16 characters"
                aria-invalid={Boolean(errors.secret)}
                className={cn("font-mono-data text-[12px]", errors.secret && "border-critical/60")}
              />
              {errors.secret ? (
                <p className="text-[11px] text-critical-ink">{errors.secret}</p>
              ) : (
                <p className="text-[11px] text-ink-muted">
                  Encrypted at rest by the gateway with AES-GCM; never returned by read APIs.
                </p>
              )}
            </div>

            {formError ? (
              <p
                role="alert"
                className="flex items-start gap-2 rounded-[2px] border border-critical/40 bg-critical/10 px-2.5 py-2 text-[12px] leading-relaxed text-critical-ink"
              >
                <AlertTriangle
                  className="mt-0.5 size-3.5 shrink-0"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <span>{formError}</span>
              </p>
            ) : null}

            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" disabled={!canAdmin || saving}>
                {saving ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Webhook className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                )}
                {saving ? "Registering…" : "Register endpoint"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-3.5">
            <div className="rounded-[4px] border border-hairline bg-surface-sunken p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-ink">{endpoint.name}</span>
                <Badge variant={endpoint.active ? "nominal" : "secondary"}>
                  {endpoint.active ? "active" : "inactive"}
                </Badge>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={resetEndpoint}
                  className="ml-auto text-ink-muted"
                >
                  New endpoint
                </Button>
              </div>
              <p className="mt-1 font-mono-data text-[11px] break-all text-ink-muted">
                {endpoint.url}
              </p>
              <p className="mt-1 font-mono-data text-[10px] text-ink-faint">id {endpoint.id}</p>
            </div>

            {formError ? (
              <p
                role="alert"
                className="flex items-start gap-2 rounded-[2px] border border-critical/40 bg-critical/10 px-2.5 py-2 text-[12px] leading-relaxed text-critical-ink"
              >
                <AlertTriangle
                  className="mt-0.5 size-3.5 shrink-0"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <span>{formError}</span>
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" onClick={() => void onSendPing()} disabled={!canAdmin || testing}>
                {testing ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Send className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                )}
                {testing ? "Sending ping…" : "Send signed test ping"}
              </Button>
              <span className="text-[11px] text-ink-muted">
                Posts a timestamped HMAC-SHA256 payload and records the receipt.
              </span>
            </div>

            <div aria-live="polite" role="status" className="space-y-2.5">
              {pingResult ? (
                <div
                  className={cn(
                    "rounded-[4px] border p-3",
                    pingResult.delivered
                      ? "border-nominal/35 bg-nominal/[0.06]"
                      : "border-critical/40 bg-critical/10",
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {pingResult.delivered ? (
                      <Badge variant="nominal">
                        <CheckCircle2 className="size-3" strokeWidth={1.5} aria-hidden="true" />
                        delivered
                      </Badge>
                    ) : (
                      <Badge variant="critical">
                        <ShieldAlert className="size-3" strokeWidth={1.5} aria-hidden="true" />
                        failed
                      </Badge>
                    )}
                    <span className="font-mono-data text-[11px] text-ink tabular-nums">
                      HTTP {pingResult.response_code ?? "—"}
                    </span>
                    <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
                      {formatMs(pingResult.latency_ms)}
                    </span>
                    <span className="ml-auto font-mono-data text-[10px] text-ink-faint tabular-nums">
                      {formatDateTimeUtc(pingResult.sent_at, { seconds: true })}
                    </span>
                  </div>
                  <p className="mt-2 font-mono-data text-[10px] break-all text-ink-muted">
                    key {pingResult.idempotency_key}
                  </p>
                  {pingResult.error ? (
                    <p className="mt-1.5 text-[11px] leading-snug break-words text-critical-ink">
                      {pingResult.error}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {mockReceipt ? (
                <div className="rounded-[4px] border border-hairline bg-surface-sunken p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="label-caps">Mock ERP receiver</span>
                    {mockReceipt.signature_valid ? (
                      <Badge variant="nominal" className="ml-auto">
                        <ShieldCheck className="size-3" strokeWidth={1.5} aria-hidden="true" />
                        signature valid
                      </Badge>
                    ) : (
                      <Badge variant="critical" className="ml-auto">
                        <ShieldAlert className="size-3" strokeWidth={1.5} aria-hidden="true" />
                        signature invalid
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 font-mono-data text-[10px] text-ink-faint tabular-nums">
                    captured {formatDateTimeUtc(mockReceipt.received_at, { seconds: true })}
                  </p>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-[11px] text-ink-muted hover:text-ink">
                      Captured headers and payload
                    </summary>
                    <pre className="scrollbar-thin mt-1.5 max-h-44 overflow-auto rounded-[2px] border border-hairline bg-surface p-2 font-mono-data text-[10px] leading-relaxed text-ink-muted">
                      {JSON.stringify(
                        {
                          headers: mockReceipt.headers,
                          body: mockReceipt.body,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </details>
                </div>
              ) : mockLookupNote ? (
                <p className="text-[11px] leading-relaxed text-ink-muted">{mockLookupNote}</p>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
