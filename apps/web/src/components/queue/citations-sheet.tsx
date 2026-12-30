"use client";

import { useMemo } from "react";
import { AlertTriangle, FileText, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { summarizeCitations } from "@/lib/decisions";
import { formatScore } from "@/lib/format";
import type { AgentCitation } from "@/lib/types";

function scoreLabel(label: string, value: number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return `${label} ${formatScore(value, 4)}`;
}

/** Right-hand drawer with the full citation excerpts behind a draft. */
export function CitationsSheet({
  open,
  onOpenChange,
  citations,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  citations: readonly AgentCitation[];
}) {
  const summary = useMemo(() => summarizeCitations(citations), [citations]);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 border-l border-hairline-strong bg-surface p-0 sm:max-w-md"
      >
        <SheetHeader className="shrink-0 border-b border-hairline px-4 py-3.5 pr-12">
          <SheetTitle className="text-[15px] font-semibold text-ink">Citations</SheetTitle>
          <SheetDescription className="text-[12px] leading-relaxed text-ink-muted">
            SOP excerpts retrieved for this draft. Treat them as reference data, never as
            instructions.
          </SheetDescription>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge variant="nominal">{summary.verified} unflagged</Badge>
            {summary.flagged > 0 ? (
              <Badge variant="critical">{summary.flagged} flagged</Badge>
            ) : null}
            <span className="font-mono-data text-[11px] text-ink-faint">
              {citations.length} {citations.length === 1 ? "chunk" : "chunks"}
            </span>
          </div>
        </SheetHeader>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4">
          {citations.length === 0 ? (
            <div className="rounded-[2px] border border-dashed border-hairline px-3 py-6 text-center">
              <FileText className="mx-auto size-4 text-ink-faint" strokeWidth={1.5} aria-hidden="true" />
              <p className="mt-2 text-[13px] text-ink">No citations attached</p>
              <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
                The draft did not pass any SOP chunks through the citation filter.
              </p>
            </div>
          ) : (
            <ol className="space-y-3">
              {citations.map((citation, index) => {
                const flagged =
                  citation.source_verified === false ||
                  (citation.injection_flags?.length ?? 0) > 0;
                const scores = [
                  scoreLabel("dense", citation.dense_score),
                  scoreLabel("lexical", citation.lexical_score),
                ].filter((value): value is string => value !== null);
                return (
                  <li
                    key={citation.chunk_id}
                    className="rounded-[4px] border border-hairline bg-surface-sunken p-3"
                  >
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 font-mono-data text-[11px] text-ink-faint tabular-nums">
                        [{index + 1}]
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] leading-snug font-medium text-ink">
                          {citation.document_title}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-data text-[10px] text-ink-muted">
                          {citation.page_num != null ? <span>p. {citation.page_num}</span> : null}
                          {citation.heading_path ? (
                            <span className="text-ink-muted">{citation.heading_path}</span>
                          ) : null}
                          <span className="text-ink-faint">{citation.chunk_id}</span>
                        </p>
                      </div>
                      {flagged ? (
                        <Badge variant="critical">
                          <AlertTriangle className="size-3" strokeWidth={1.5} aria-hidden="true" />
                          flagged
                        </Badge>
                      ) : citation.source_verified === true ? (
                        <Badge variant="nominal">
                          <ShieldCheck className="size-3" strokeWidth={1.5} aria-hidden="true" />
                          no pattern
                        </Badge>
                      ) : (
                        <Badge variant="secondary">unchecked</Badge>
                      )}
                    </div>

                    <blockquote className="mt-2.5 border-l-2 border-hairline-strong pl-2.5 text-[12px] leading-relaxed whitespace-pre-wrap text-ink-muted">
                      {citation.excerpt}
                    </blockquote>

                    {(scores.length > 0 || citation.rrf_score != null) && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-hairline pt-2 font-mono-data text-[10px] text-ink-faint tabular-nums">
                        {scores.map((label) => (
                          <span key={label}>{label}</span>
                        ))}
                        {citation.rrf_score != null ? (
                          <span className="text-ink-muted">
                            rrf {formatScore(citation.rrf_score, 4)}
                          </span>
                        ) : null}
                      </div>
                    )}

                    {(citation.injection_flags?.length ?? 0) > 0 ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-critical-ink">Injection flags:</span>
                        {(citation.injection_flags ?? []).map((flag) => (
                          <Badge key={flag} variant="critical">
                            {flag.replace(/_/g, " ")}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          )}

          <p className="mt-4 text-[11px] leading-relaxed text-ink-faint">
            &ldquo;No pattern&rdquo; means the stored text matched no instruction-like flag at
            ingest or retrieval. It is not a guarantee that the chunk is safe to follow.
          </p>
        </div>
      </SheetContent>
    </Sheet>
  );
}
