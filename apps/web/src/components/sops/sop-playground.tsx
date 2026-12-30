"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { errorMessage, isAbortError } from "@/lib/api";
import { formatMs, formatScore } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { DEFAULT_RRF_OPTIONS, isServerFusion, type RrfOptions } from "@/lib/rrf";
import { RETRIEVAL_MODES, sopSearchSchema } from "@/lib/schemas";
import {
  previewHybridRrf,
  RETRIEVAL_MODE_DESCRIPTIONS,
  RETRIEVAL_MODE_LABELS,
  type HybridPreviewRow,
} from "@/lib/sops";
import type { RagCitation, RagSearchResponse, RetrievalMode } from "@/lib/types";
import { cn } from "@/lib/utils";
import { RrfControls } from "./rrf-controls";
import { SopCitationSheet, type SopCitationDetail } from "./sop-citation-sheet";

const LIMIT_OPTIONS = [5, 8, 12] as const;

interface ColumnResult {
  status: "idle" | "loading" | "success" | "error";
  response: RagSearchResponse | null;
  error: string | null;
}

type ResultsState = Record<RetrievalMode, ColumnResult>;

const IDLE_COLUMN: ColumnResult = { status: "idle", response: null, error: null };
const LOADING_COLUMN: ColumnResult = { status: "loading", response: null, error: null };
const INITIAL_RESULTS: ResultsState = {
  dense: IDLE_COLUMN,
  lexical: IDLE_COLUMN,
  hybrid: IDLE_COLUMN,
};
const EMPTY_CITATIONS: RagCitation[] = [];

function isFlagged(citation: RagCitation): boolean {
  return citation.source_verified === false || (citation.injection_flags?.length ?? 0) > 0;
}

function candidateSummary(mode: RetrievalMode, response: RagSearchResponse): string {
  const parts: string[] = [];
  if (mode !== "lexical" && response.dense_candidates != null) {
    parts.push(`dense candidates ${response.dense_candidates}`);
  }
  if (mode !== "dense" && response.lexical_candidates != null) {
    parts.push(`lexical candidates ${response.lexical_candidates}`);
  }
  if (response.reranked) parts.push("reranked");
  return parts.join(" · ");
}

function scoreLine(
  mode: RetrievalMode,
  citation: RagCitation,
  preview: HybridPreviewRow | null,
): string[] {
  const parts: string[] = [];
  if (mode === "dense") {
    if (citation.dense_score != null) parts.push(`dense ${formatScore(citation.dense_score, 4)}`);
    if (citation.rerank_score != null) parts.push(`rerank ${formatScore(citation.rerank_score, 4)}`);
  } else if (mode === "lexical") {
    if (citation.lexical_score != null) {
      parts.push(`lexical ${formatScore(citation.lexical_score, 4)}`);
    }
    if (citation.rerank_score != null) parts.push(`rerank ${formatScore(citation.rerank_score, 4)}`);
  } else if (preview) {
    parts.push(`preview rrf ${formatScore(preview.previewScore, 4)}`);
    parts.push(`server ${formatScore(preview.serverScore, 4)}`);
  } else {
    if (citation.dense_rank != null) parts.push(`dense #${citation.dense_rank}`);
    if (citation.lexical_rank != null) parts.push(`lexical #${citation.lexical_rank}`);
    if (citation.rrf_score != null) parts.push(`rrf ${formatScore(citation.rrf_score, 4)}`);
  }
  return parts;
}

function CitationCard({
  citation,
  rank,
  mode,
  preview,
  previewActive,
  onOpen,
}: {
  citation: RagCitation;
  rank: number;
  mode: RetrievalMode;
  preview: HybridPreviewRow | null;
  previewActive: boolean;
  onOpen: () => void;
}) {
  const flagged = isFlagged(citation);
  const lines = scoreLine(mode, citation, previewActive ? preview : null);
  const moved = previewActive && preview ? preview.moved : false;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="block w-full rounded-[2px] border border-hairline bg-surface-sunken p-2.5 text-left transition-colors duration-120 hover:border-hairline-strong hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      aria-label={`Open details for result ${rank}: ${citation.document_title || "untitled chunk"}`}
    >
      <div className="flex items-start gap-2">
        <span className="mt-px shrink-0 font-mono-data text-[10px] text-ink-faint tabular-nums">
          #{rank}
        </span>
        <div className="min-w-0 flex-1">
          <p
            className="truncate text-[12px] leading-snug font-medium text-ink"
            title={citation.document_title}
          >
            {citation.document_title || "Untitled document"}
          </p>
          <p className="mt-0.5 flex min-w-0 items-center gap-x-2 font-mono-data text-[10px] text-ink-muted">
            {citation.page_num != null ? <span className="shrink-0">p. {citation.page_num}</span> : null}
            {citation.heading_path ? (
              <span className="truncate" title={citation.heading_path}>
                {citation.heading_path}
              </span>
            ) : null}
          </p>
        </div>
        {flagged ? (
          <Badge variant="critical" className="shrink-0">
            <AlertTriangle className="size-3" strokeWidth={1.5} aria-hidden="true" />
            flagged
          </Badge>
        ) : citation.source_verified ? (
          <ShieldCheck
            className="mt-0.5 size-3.5 shrink-0 text-nominal"
            strokeWidth={1.5}
            aria-label="No instruction pattern matched"
          />
        ) : null}
      </div>

      <p className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-ink-muted">
        {citation.excerpt || "No excerpt returned."}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-hairline pt-1.5 font-mono-data text-[10px] text-ink-faint tabular-nums">
        {lines.map((line) => (
          <span key={line}>{line}</span>
        ))}
        {moved && preview ? (
          <span
            className={cn(
              "inline-flex items-center gap-0.5",
              preview.rankDelta > 0 ? "text-warning" : "text-ink-muted",
            )}
          >
            {preview.rankDelta > 0 ? (
              <ArrowUp className="size-3" strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <ArrowDown className="size-3" strokeWidth={1.5} aria-hidden="true" />
            )}
            {preview.rankDelta > 0
              ? `up ${preview.rankDelta}`
              : `down ${Math.abs(preview.rankDelta)}`}
          </span>
        ) : null}
      </div>
    </button>
  );
}

function ModeColumn({
  mode,
  state,
  previewActive,
  previewRows,
  onOpen,
  onRetry,
}: {
  mode: RetrievalMode;
  state: ColumnResult;
  previewActive: boolean;
  previewRows: HybridPreviewRow[];
  onOpen: (
    citation: RagCitation,
    mode: RetrievalMode,
    preview: SopCitationDetail["preview"],
  ) => void;
  onRetry: () => void;
}) {
  const label = RETRIEVAL_MODE_LABELS[mode];
  const response = state.response;
  const summary = response ? candidateSummary(mode, response) : "";

  let rows: Array<{ citation: RagCitation; rank: number; preview: HybridPreviewRow | null }> = [];
  if (response) {
    if (mode === "hybrid" && previewActive) {
      rows = previewRows.map((row) => ({
        citation: row.citation,
        rank: row.previewRank,
        preview: row,
      }));
    } else {
      rows = response.citations.map((citation, index) => ({
        citation,
        rank: index + 1,
        preview: null,
      }));
    }
  }

  return (
    <section
      aria-label={`${label} retrieval results`}
      className="flex min-w-0 flex-col rounded-[4px] border border-hairline bg-surface"
    >
      <header className="shrink-0 border-b border-hairline px-3 py-2.5">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold text-ink">{label}</h3>
          {mode === "hybrid" && previewActive && response ? (
            <Badge variant="warning">local preview</Badge>
          ) : null}
          {state.status === "loading" ? (
            <span
              role="status"
              className="ml-auto inline-flex items-center gap-1 font-mono-data text-[10px] tracking-[0.04em] text-ink-muted uppercase"
            >
              <RefreshCw className="size-3 animate-spin" strokeWidth={1.5} aria-hidden="true" />
              searching
            </span>
          ) : response ? (
            <span className="ml-auto font-mono-data text-[11px] text-ink-muted tabular-nums">
              {response.citations.length} results · {formatMs(response.latency_ms)}
            </span>
          ) : (
            <Badge variant="secondary" className="ml-auto">
              not run
            </Badge>
          )}
        </div>
        <p className="mt-1 text-[11px] leading-snug text-ink-muted">
          {RETRIEVAL_MODE_DESCRIPTIONS[mode]}
        </p>
        {response && summary ? (
          <p className="mt-1 font-mono-data text-[10px] text-ink-faint tabular-nums">{summary}</p>
        ) : null}
      </header>

      <div className="scrollbar-thin max-h-[440px] min-h-0 flex-1 overflow-y-auto p-2 lg:max-h-[560px]">
        {state.status === "loading" ? (
          <div className="space-y-2" aria-busy="true" aria-label={`Loading ${label} results`}>
            {Array.from({ length: 3 }, (_, index) => (
              <div key={index} className="rounded-[2px] border border-hairline p-2.5">
                <Skeleton className="h-3 w-2/3" />
                <Skeleton className="mt-1.5 h-2.5 w-1/3" />
                <Skeleton className="mt-2 h-2.5 w-full" />
                <Skeleton className="mt-1 h-2.5 w-4/5" />
              </div>
            ))}
          </div>
        ) : state.status === "error" ? (
          <div className="flex flex-col items-start gap-2 px-1.5 py-3">
            <p role="alert" className="text-[12px] leading-relaxed text-critical-ink">
              {label} search failed: {state.error}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              <RefreshCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              Retry comparison
            </Button>
          </div>
        ) : state.status === "success" && rows.length === 0 ? (
          <div className="px-2 py-6 text-center">
            <p className="text-[12px] font-medium text-ink">No chunks matched</p>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
              {mode === "lexical"
                ? "Try fewer or different keywords, or compare with dense retrieval."
                : "Try a shorter phrase closer to the SOP wording, or upload a SOP that covers this topic."}
            </p>
          </div>
        ) : state.status === "success" ? (
          <ol className="space-y-2">
            {rows.map(({ citation, rank, preview }) => (
              <li key={`${citation.chunk_id}-${rank}`}>
                <CitationCard
                  citation={citation}
                  rank={rank}
                  mode={mode}
                  preview={preview}
                  previewActive={previewActive}
                  onOpen={() =>
                    onOpen(
                      citation,
                      mode,
                      mode === "hybrid" && previewActive && preview
                        ? {
                            score: preview.previewScore,
                            denseContribution: preview.denseContribution,
                            lexicalContribution: preview.lexicalContribution,
                          }
                        : null,
                    )
                  }
                />
              </li>
            ))}
          </ol>
        ) : (
          <div className="px-2 py-6 text-center">
            <p className="text-[12px] leading-relaxed text-ink-muted">
              Run a query to see {label.toLowerCase()} results here.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

/** Dense vs lexical vs hybrid retrieval playground with a local RRF preview. */
export function SopPlayground() {
  const queryId = useId();
  const rerankId = useId();
  const queryErrorId = useId();

  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState<number>(8);
  const [useReranker, setUseReranker] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [results, setResults] = useState<ResultsState>(INITIAL_RESULTS);
  const [rrfOptions, setRrfOptions] = useState<RrfOptions>(DEFAULT_RRF_OPTIONS);
  const [lastRun, setLastRun] = useState<{ query: string; limit: number; reranker: boolean } | null>(
    null,
  );
  const [detail, setDetail] = useState<SopCitationDetail | null>(null);

  const controllersRef = useRef<Partial<Record<RetrievalMode, AbortController>>>({});
  const runIdRef = useRef(0);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      Object.values(controllersRef.current).forEach((controller) => controller?.abort());
    };
  }, []);

  const runComparison = useCallback(() => {
    const parsed = sopSearchSchema.safeParse({
      query,
      mode: "hybrid",
      limit,
      use_reranker: useReranker,
    });
    if (!parsed.success) {
      setQueryError(parsed.error.issues[0]?.message ?? "Enter a query to search SOPs.");
      return;
    }
    const cleanQuery = parsed.data.query;

    Object.values(controllersRef.current).forEach((controller) => controller?.abort());
    const runId = ++runIdRef.current;
    const controllers: Partial<Record<RetrievalMode, AbortController>> = {};
    controllersRef.current = controllers;

    setQueryError(null);
    setResults({
      dense: LOADING_COLUMN,
      lexical: LOADING_COLUMN,
      hybrid: LOADING_COLUMN,
    });
    setLastRun({ query: cleanQuery, limit: parsed.data.limit, reranker: parsed.data.use_reranker });

    for (const mode of RETRIEVAL_MODES) {
      const controller = new AbortController();
      controllers[mode] = controller;
      gateway
        .searchSops(
          {
            query: cleanQuery,
            mode,
            limit: parsed.data.limit,
            use_reranker: parsed.data.use_reranker,
          },
          controller.signal,
        )
        .then((response) => {
          if (runIdRef.current !== runId) return;
          setResults((prev) => ({
            ...prev,
            [mode]: { status: "success", response, error: null },
          }));
        })
        .catch((error: unknown) => {
          if (runIdRef.current !== runId || isAbortError(error)) return;
          setResults((prev) => ({
            ...prev,
            [mode]: { status: "error", response: null, error: errorMessage(error) },
          }));
        });
    }
  }, [limit, query, useReranker]);

  const running = RETRIEVAL_MODES.some((mode) => results[mode].status === "loading");

  const hybridResponse = results.hybrid.response;
  const hybridCitations = hybridResponse?.citations ?? EMPTY_CITATIONS;
  const previewRows = useMemo(
    () => previewHybridRrf(hybridCitations, rrfOptions),
    [hybridCitations, rrfOptions],
  );
  const previewActive = !isServerFusion(rrfOptions);
  const movedCount = useMemo(
    () => (previewActive ? previewRows.filter((row) => row.moved).length : 0),
    [previewActive, previewRows],
  );
  const hybridReady = results.hybrid.status === "success" && hybridCitations.length > 0;

  const openCitation = useCallback(
    (citation: RagCitation, mode: RetrievalMode, preview: SopCitationDetail["preview"]) => {
      setDetail({
        citation,
        mode,
        query: lastRun?.query ?? "",
        preview,
      });
    },
    [lastRun],
  );

  const staleQueryNotice =
    lastRun && lastRun.query !== query.trim() ? lastRun.query : null;

  return (
    <section aria-label="Retrieval comparison" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-[15px] font-semibold text-ink">Retrieval playground</h2>
          <p className="mt-0.5 text-[12px] leading-relaxed text-ink-muted">
            Compare dense, lexical, and hybrid retrieval on the same query. Each column is a live
            request to the RAG service for this workspace.
          </p>
        </div>
        {lastRun ? (
          <p className="font-mono-data text-[10px] text-ink-faint tabular-nums">
            last run · top {lastRun.limit} · reranker {lastRun.reranker ? "on" : "off"}
          </p>
        ) : null}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          runComparison();
        }}
        className="rounded-[4px] border border-hairline bg-surface p-3.5"
      >
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor={queryId} className="text-[12px] text-ink-muted">
              Query
            </Label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-faint"
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <Input
                id={queryId}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  if (queryError) setQueryError(null);
                }}
                placeholder="e.g. cyclone mooring checklist for container berths"
                maxLength={2000}
                autoComplete="off"
                aria-invalid={queryError ? true : undefined}
                aria-describedby={queryError ? queryErrorId : undefined}
                className="pl-8 text-[13px]"
              />
            </div>
            {queryError ? (
              <p id={queryErrorId} role="alert" className="text-[11px] text-critical-ink">
                {queryError}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
            <div className="space-y-1.5">
              <Label className="text-[12px] text-ink-muted">Top K</Label>
              <Select
                value={String(limit)}
                onValueChange={(value) => setLimit(Number(value))}
              >
                <SelectTrigger
                  className="h-8 w-[80px] text-[13px]"
                  aria-label="Results per retrieval mode"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {LIMIT_OPTIONS.map((option) => (
                    <SelectItem key={option} value={String(option)}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex h-8 items-center gap-2 rounded-[2px] border border-hairline bg-surface-sunken px-2.5">
              <Switch
                id={rerankId}
                checked={useReranker}
                onCheckedChange={setUseReranker}
                aria-label="Use cross-encoder reranker"
              />
              <Label htmlFor={rerankId} className="text-[12px] text-ink-muted">
                Reranker
              </Label>
            </div>

            <Button type="submit" size="default" disabled={running}>
              {running ? (
                <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Play className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              )}
              {running ? "Retrieving…" : "Run comparison"}
            </Button>
          </div>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
          The reranker loads a second transformer model on CPU and is off by default. Leave it off
          on low-memory machines. Press Enter in the query field to run.
        </p>
        {staleQueryNotice ? (
          <p className="mt-1.5 text-[11px] leading-relaxed text-warning">
            The results below are for &ldquo;{staleQueryNotice}&rdquo;. Run the comparison to
            replace them.
          </p>
        ) : null}
      </form>

      <RrfControls
        options={rrfOptions}
        onChange={setRrfOptions}
        onReset={() => setRrfOptions(DEFAULT_RRF_OPTIONS)}
        candidateCount={hybridCitations.length}
        movedCount={movedCount}
        enabled={hybridReady}
      />

      <div className="grid gap-3 lg:grid-cols-3">
        {RETRIEVAL_MODES.map((mode) => (
          <ModeColumn
            key={mode}
            mode={mode}
            state={results[mode]}
            previewActive={previewActive}
            previewRows={previewRows}
            onOpen={openCitation}
            onRetry={runComparison}
          />
        ))}
      </div>

      <SopCitationSheet
        detail={detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      />
    </section>
  );
}
