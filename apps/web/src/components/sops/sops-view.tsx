"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpenText } from "lucide-react";
import { toast } from "sonner";
import { roleAtLeast, useAuth } from "@/components/auth-provider";
import { useNowSeconds } from "@/hooks/use-now";
import { errorMessage, isAbortError } from "@/lib/api";
import { gateway } from "@/lib/gateway";
import type { RagDocument, RagIngestResponse } from "@/lib/types";
import { DocsTable } from "./docs-table";
import { SopPlayground } from "./sop-playground";
import { SopUpload } from "./sop-upload";

const DOCUMENT_LIMIT = 100;

/** SOP library: upload PDFs, scan the index, and compare retrieval modes. */
export function SopsView() {
  const { user } = useAuth();
  const canUpload = roleAtLeast(user, "operator");
  const now = useNowSeconds();

  const [documents, setDocuments] = useState<RagDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadDocuments = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const rows = await gateway.listSops(DOCUMENT_LIMIT, controller.signal);
      if (controller.signal.aborted) return;
      setDocuments(rows);
      setError(null);
    } catch (err) {
      if (isAbortError(err)) return;
      setError(errorMessage(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void loadDocuments();
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [loadDocuments]);

  const handleUploaded = useCallback(
    (result: RagIngestResponse, title: string) => {
      const flagged = result.document.suspicious_chunk_count;
      const description = result.deduplicated
        ? `This PDF was already indexed as "${result.document.title}".`
        : `${result.chunks_created} ${result.chunks_created === 1 ? "chunk" : "chunks"} indexed${flagged > 0 ? `, ${flagged} flagged for instruction-like text` : ""}.`;
      if (flagged > 0) {
        toast.warning(`Uploaded "${title}"`, { description });
      } else {
        toast.success(`Uploaded "${title}"`, { description });
      }
      void loadDocuments();
    },
    [loadDocuments],
  );

  return (
    <div className="scrollbar-thin h-full min-h-0 overflow-y-auto">
      <div className="w-full space-y-5 px-4 py-4 sm:px-5 lg:px-6">
        <header className="flex items-start gap-3">
          <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-[2px] border border-hairline bg-surface">
            <BookOpenText className="size-4 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.01em] text-ink">
              SOP library
            </h1>
            <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-ink-muted">
              Upload standard operating procedures as PDFs. The service chunks them, scans for
              instruction-like patterns, embeds them with all-MiniLM-L6-v2 on CPU, and indexes
              dense vectors and full-text search for hybrid retrieval.
            </p>
          </div>
        </header>

        <div className="grid items-start gap-3 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]">
          <SopUpload canUpload={canUpload} onUploaded={handleUploaded} />
          <DocsTable
            documents={documents}
            loading={loading}
            error={error}
            onRetry={() => void loadDocuments()}
            now={now}
          />
        </div>

        <SopPlayground />
      </div>
    </div>
  );
}
