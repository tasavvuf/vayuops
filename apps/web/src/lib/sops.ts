import { formatBytes } from "./format";
import type { RrfOptions } from "./rrf";
import { fuseRrf } from "./rrf";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from "./schemas";
import type { RagCitation, RetrievalMode } from "./types";

export const PDF_MIME = "application/pdf";

export const RETRIEVAL_MODE_LABELS: Record<RetrievalMode, string> = {
  dense: "Dense",
  lexical: "Lexical",
  hybrid: "Hybrid",
};

export const RETRIEVAL_MODE_DESCRIPTIONS: Record<RetrievalMode, string> = {
  dense: "pgvector cosine similarity over all-MiniLM-L6-v2 embeddings.",
  lexical: "Postgres full-text search over chunk tsvector with ts_rank_cd.",
  hybrid: "Reciprocal Rank Fusion over dense and lexical candidates (server k=60, equal weights).",
};

export type SopFileLike = Pick<File, "name" | "type" | "size">;

/**
 * Client-side pre-check before a PDF upload hits the gateway's streaming
 * multipart parser. Mirrors the gateway's MIME/extension and size limits.
 */
export function validateSopFile(file: SopFileLike): string | null {
  if (file.size <= 0) return "This file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) {
    return `This file is ${formatBytes(file.size)}. The upload limit is ${MAX_UPLOAD_MB} MB.`;
  }
  const looksLikePdf =
    file.type === PDF_MIME || file.name.toLowerCase().endsWith(".pdf");
  if (!looksLikePdf) return "Only PDF files are accepted.";
  return null;
}

/** Turn "cyclone_sop-v2.pdf" into a default title for the upload form. */
export function titleFromFilename(filename: string): string {
  const base = filename
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "Untitled SOP";
  return base.slice(0, 120);
}

export interface HybridPreviewRow {
  citation: RagCitation;
  /** 1-based position in the server's hybrid result list. */
  serverRank: number;
  /** 1-based position after re-scoring with the preview options. */
  previewRank: number;
  /** Score the server reported for its own fusion, when present. */
  serverScore: number | null;
  /** Score recomputed locally with the preview k and weights. */
  previewScore: number;
  denseContribution: number;
  lexicalContribution: number;
  moved: boolean;
  /** Positive when the row moved up compared with the server order. */
  rankDelta: number;
}

/**
 * Re-rank the hybrid candidates already returned by the server using local
 * RRF weights. Candidates without dense or lexical ranks score zero on that
 * side; no new candidates are invented.
 */
export function previewHybridRrf(
  citations: readonly RagCitation[],
  options: RrfOptions,
): HybridPreviewRow[] {
  const serverRankById = new Map<string, number>();
  citations.forEach((citation, index) => {
    if (!serverRankById.has(citation.chunk_id)) {
      serverRankById.set(citation.chunk_id, index + 1);
    }
  });
  const fused = fuseRrf(citations, options);
  return fused.map((row, index) => {
    const previewRank = index + 1;
    const serverRank = serverRankById.get(row.item.chunk_id) ?? previewRank;
    return {
      citation: row.item,
      serverRank,
      previewRank,
      serverScore: row.item.rrf_score ?? null,
      previewScore: row.score,
      denseContribution: row.denseContribution,
      lexicalContribution: row.lexicalContribution,
      moved: previewRank !== serverRank,
      rankDelta: serverRank - previewRank,
    };
  });
}
