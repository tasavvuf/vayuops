"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, CheckCircle2, Circle, PlugZap } from "lucide-react";
import { toast } from "sonner";
import { roleAtLeast, useAuth } from "@/components/auth-provider";
import { SopUpload } from "@/components/sops/sop-upload";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  RagIngestResponse,
  Site,
  WebhookEndpoint,
  WebhookTestPingResult,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { SiteStep } from "./site-step";
import { WebhookSetup } from "./webhook-setup";

type StepId = 1 | 2;

function ChecklistItem({
  done,
  label,
  detail,
}: {
  done: boolean;
  label: string;
  detail: string;
}) {
  return (
    <li className="flex items-start gap-2">
      {done ? (
        <CheckCircle2
          className="mt-0.5 size-3.5 shrink-0 text-nominal"
          strokeWidth={1.5}
          aria-hidden="true"
        />
      ) : (
        <Circle
          className="mt-0.5 size-3.5 shrink-0 text-ink-faint"
          strokeWidth={1.5}
          aria-hidden="true"
        />
      )}
      <div className="min-w-0">
        <p className={cn("text-[12px] font-medium", done ? "text-ink" : "text-ink-muted")}>
          {label}
        </p>
        <p className="text-[11px] text-ink-faint">{detail}</p>
      </div>
    </li>
  );
}

/** Two-step first-run wizard: site + thresholds, then SOPs + signed webhook. */
export function OnboardingView() {
  const { user } = useAuth();
  const canOperate = roleAtLeast(user, "operator");
  const canAdmin = roleAtLeast(user, "admin");

  const [step, setStep] = useState<StepId>(1);
  const [createdSite, setCreatedSite] = useState<Site | null>(null);
  const [uploadedCount, setUploadedCount] = useState(0);
  const [lastUploadTitle, setLastUploadTitle] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState<WebhookEndpoint | null>(null);
  const [pingResult, setPingResult] = useState<WebhookTestPingResult | null>(null);

  const handleSiteCreated = useCallback((site: Site) => {
    setCreatedSite(site);
    setStep(2);
  }, []);

  const handleUploaded = useCallback((result: RagIngestResponse, title: string) => {
    setUploadedCount((count) => count + 1);
    setLastUploadTitle(title);
    const flagged = result.document.suspicious_chunk_count;
    const description = result.deduplicated
      ? `Already indexed as "${result.document.title}".`
      : `${result.chunks_created} ${result.chunks_created === 1 ? "chunk" : "chunks"} indexed${flagged > 0 ? `, ${flagged} flagged` : ""}.`;
    if (flagged > 0) {
      toast.warning(`Uploaded "${title}"`, { description });
    } else {
      toast.success(`Uploaded "${title}"`, { description });
    }
  }, []);

  const handleEndpointRegistered = useCallback((next: WebhookEndpoint) => {
    setEndpoint(next);
    setPingResult(null);
  }, []);

  const handleTestPingCompleted = useCallback((result: WebhookTestPingResult) => {
    setPingResult(result);
  }, []);

  return (
    <div className="scrollbar-thin h-full min-h-0 overflow-y-auto">
      <div className="w-full space-y-4 px-4 py-4 sm:px-5 lg:px-6">
        <header className="flex flex-wrap items-start gap-3">
          <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-[2px] border border-hairline bg-surface">
            <PlugZap className="size-4 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.01em] text-ink">
              Onboarding
            </h1>
            <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-ink-muted">
              Add a monitored site with its disruption threshold rubric, attach SOP PDFs, and
              verify an HMAC-signed webhook endpoint before running triage.
            </p>
          </div>
          <Button asChild variant="outline" size="sm">
            <Link href="/console">
              Open dispatch console
              <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            </Link>
          </Button>
        </header>

        <nav aria-label="Onboarding steps" className="grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => setStep(1)}
            aria-current={step === 1 ? "step" : undefined}
            className={cn(
              "flex items-center gap-3 rounded-[4px] border px-3.5 py-2.5 text-left transition-colors duration-120",
              step === 1
                ? "border-warning/60 bg-surface text-ink"
                : "border-hairline bg-surface-sunken text-ink-muted hover:border-hairline-strong hover:text-ink",
            )}
          >
            <span
              className={cn(
                "grid size-6 shrink-0 place-items-center rounded-[2px] border font-mono-data text-[11px]",
                createdSite
                  ? "border-nominal/40 bg-nominal/10 text-nominal"
                  : step === 1
                    ? "border-warning/50 bg-warning/10 text-warning"
                    : "border-hairline-strong text-ink-muted",
              )}
            >
              1
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium">Site and thresholds</span>
              <span className="block truncate text-[11px] text-ink-muted">
                {createdSite ? createdSite.name : "Coordinates and rubric preset"}
              </span>
            </span>
            {createdSite ? <Badge variant="nominal">done</Badge> : null}
          </button>

          <button
            type="button"
            onClick={() => setStep(2)}
            aria-current={step === 2 ? "step" : undefined}
            className={cn(
              "flex items-center gap-3 rounded-[4px] border px-3.5 py-2.5 text-left transition-colors duration-120",
              step === 2
                ? "border-warning/60 bg-surface text-ink"
                : "border-hairline bg-surface-sunken text-ink-muted hover:border-hairline-strong hover:text-ink",
            )}
          >
            <span
              className={cn(
                "grid size-6 shrink-0 place-items-center rounded-[2px] border font-mono-data text-[11px]",
                pingResult?.delivered
                  ? "border-nominal/40 bg-nominal/10 text-nominal"
                  : step === 2
                    ? "border-warning/50 bg-warning/10 text-warning"
                    : "border-hairline-strong text-ink-muted",
              )}
            >
              2
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium">SOPs and webhook</span>
              <span className="block truncate text-[11px] text-ink-muted">
                Attach PDFs and send a signed test ping
              </span>
            </span>
            {pingResult?.delivered ? <Badge variant="nominal">verified</Badge> : null}
          </button>
        </nav>

        <section
          aria-label="Setup checklist"
          className="rounded-[4px] border border-hairline bg-surface px-3.5 py-3"
        >
          <ul className="grid gap-3 sm:grid-cols-3">
            <ChecklistItem
              done={Boolean(createdSite)}
              label="Monitored site"
              detail={createdSite ? createdSite.name : "Pending step 1"}
            />
            <ChecklistItem
              done={uploadedCount > 0}
              label="SOP attached"
              detail={
                uploadedCount > 0
                  ? `${uploadedCount} uploaded (${lastUploadTitle ?? "indexed"})`
                  : "Optional if SOPs are already indexed"
              }
            />
            <ChecklistItem
              done={Boolean(pingResult?.delivered)}
              label="Webhook verified"
              detail={
                pingResult?.delivered
                  ? `HTTP ${pingResult.response_code ?? "—"} delivered`
                  : endpoint
                    ? "Endpoint registered; send test ping"
                    : "Pending registration"
              }
            />
          </ul>
        </section>

        {step === 1 ? (
          <SiteStep
            canCreate={canOperate}
            createdSite={createdSite}
            onSiteCreated={handleSiteCreated}
            onResetSite={() => setCreatedSite(null)}
            onContinue={() => setStep(2)}
          />
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-hairline bg-surface-sunken px-3.5 py-2.5 text-[12px]">
              {createdSite ? (
                <p className="text-ink-muted">
                  Finishing setup for{" "}
                  <span className="font-medium text-ink">{createdSite.name}</span>. New webhook
                  endpoints in this step will be scoped to it.
                </p>
              ) : (
                <p className="text-ink-muted">
                  No site created in step 1 yet. SOPs and workspace-wide webhooks can still be
                  configured here.
                </p>
              )}
              <Button type="button" variant="ghost" size="xs" onClick={() => setStep(1)}>
                <ArrowLeft className="size-3" strokeWidth={1.5} aria-hidden="true" />
                Back to site
              </Button>
            </div>

            <div className="grid items-start gap-4 lg:grid-cols-[minmax(280px,360px)_minmax(0,1fr)]">
              <SopUpload canUpload={canOperate} onUploaded={handleUploaded} />
              <WebhookSetup
                canAdmin={canAdmin}
                site={createdSite}
                onEndpointRegistered={handleEndpointRegistered}
                onTestPingCompleted={handleTestPingCompleted}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-3">
              <Button type="button" variant="outline" size="sm" onClick={() => setStep(1)}>
                <ArrowLeft className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Back to step 1
              </Button>
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link href="/sops">Open SOP library</Link>
                </Button>
                <Button asChild size="sm">
                  <Link href="/console">
                    Open dispatch console
                    <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
