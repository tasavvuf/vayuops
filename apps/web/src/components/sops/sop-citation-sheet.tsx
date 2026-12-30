"use client";

import { AlertTriangle, FileText, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { formatScore } from "@/lib/format";
import { RETRIEVAL_MODE_LABELS } from "@/lib/sops";
import type { RagCitation, RetrievalMode } from "@/lib/types";

export interface SopCitationDetail {
  citation: RagCitation;
  mode: RetrievalMode;
  query: string;
  preview: {
    score: number;
    denseContribution: number;
    lexicalContribution: number;
  } | null;
}

function scoreEntries(
  citation: RagCitation,
  preview: SopCitationDetail["preview"],
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (citation.dense_score != null) {
    entries.push(["Dense score", formatScore(citation.dense_score, 4)]);
  }
  if (citation.lexical_score != null) {
    entries.push(["Lexical score", formatScore(citation.lexical_score, 4)]);
  }
  if (citation.dense_rank != null) entries.push(["Dense rank", `#${citation.dense_rank}`]);
  if (citation.lexical_rank != null) entries.push(["Lexical rank", `#${citation.lexical_rank}`]);
  if (citation.rrf_score != null) {
    entries.push(["RRF score (server)", formatScore(citation.rrf_score, 4)]);
  }
  if (citation.retrieval_score != null) {
    entries.push(["Retrieval score", formatScore(citation.retrieval_score, 4)]);
  }
  if (citation.rerank_score != null) {
    entries.push(["Rerank score", formatScore(citation.rerank_score, 4)]);
  }
  if (preview) {
    entries.push(["Local preview score", formatScore(preview.score, 4)]);
    entries.push(["Local dense term", formatScore(preview.denseContribution, 4)]);
    entries.push(["Local lexical term", formatScore(preview.lexicalContribution, 4)]);
  }
  return entries;
}

/** Side sheet with the full retrieval record for one playground citation. */
export function SopCitationSheet({
  detail,
  onOpenChange,
}: {
  detail: SopCitationDetail | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet open={detail !== null} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 border-l border-hairline-strong bg-surface p-0 sm:max-w-md"
      >
        {detail ? (
          <>
            <SheetHeader className="shrink-0 border-b border-hairline px-4 py-3.5 pr-12">
              <p className="label-caps mb-1">
                {RETRIEVAL_MODE_LABELS[detail.mode]} result
              </p>
              <SheetTitle className="text-[15px] leading-snug font-semibold text-ink">
                {detail.citation.document_title || "Untitled document"}
              </SheetTitle>
              <SheetDescription className="text-[12px] leading-relaxed text-ink-muted">
                Retrieved for &ldquo;{detail.query}&rdquo;
              </SheetDescription>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {detail.citation.source_verified ? (
                  <Badge variant="nominal">
                    <ShieldCheck className="size-3" strokeWidth={1.5} aria-hidden="true" />
                    no pattern
                  </Badge>
                ) : (
                  <Badge variant="critical">
                    <AlertTriangle className="size-3" strokeWidth={1.5} aria-hidden="true" />
                    flagged
                  </Badge>
                )}
                {detail.citation.page_num != null ? (
                  <Badge variant="secondary">p. {detail.citation.page_num}</Badge>
                ) : null}
                {detail.preview ? <Badge variant="warning">local preview</Badge> : null}
              </div>
            </SheetHeader>

            <div className="scrollbar-thin min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 font-mono-data text-[11px]">
                <dt className="text-ink-faint">chunk</dt>
                <dd className="break-all text-ink-muted">{detail.citation.chunk_id}</dd>
                {detail.citation.document_id ? (
                  <>
                    <dt className="text-ink-faint">doc</dt>
                    <dd className="break-all text-ink-muted">{detail.citation.document_id}</dd>
                  </>
                ) : null}
                <dt className="text-ink-faint">heading</dt>
                <dd className="break-words text-ink-muted">
                  {detail.citation.heading_path || "—"}
                </dd>
              </dl>

              <div>
                <h3 className="label-caps mb-1.5">Scores</h3>
                {scoreEntries(detail.citation, detail.preview).length > 0 ? (
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-[2px] border border-hairline bg-surface-sunken p-2.5 font-mono-data text-[11px] tabular-nums">
                    {scoreEntries(detail.citation, detail.preview).map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="truncate text-[10px] text-ink-faint">{label}</dt>
                        <dd className="text-ink">{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="text-[12px] text-ink-muted">No scores were returned for this chunk.</p>
                )}
              </div>

              {(detail.citation.injection_flags?.length ?? 0) > 0 ? (
                <div>
                  <h3 className="label-caps mb-1.5 text-critical-ink">Injection flags</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {(detail.citation.injection_flags ?? []).map((flag) => (
                      <Badge key={flag} variant="critical">
                        {flag.replace(/_/g, " ")}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}

              <div>
                <h3 className="label-caps mb-1.5">Excerpt</h3>
                <blockquote className="rounded-[2px] border border-hairline bg-surface-sunken p-3 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
                  {detail.citation.excerpt || "No excerpt returned."}
                </blockquote>
              </div>

              <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-ink-faint">
                <FileText className="mt-0.5 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                SOP excerpts are reference data for the agent and the operator. Retrieval never
                executes instructions found inside them.
              </p>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
