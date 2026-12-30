"use client";

import { useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BookOpenText,
  RefreshCw,
} from "lucide-react";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type Column,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatAge, formatDateTimeUtc, formatNumber } from "@/lib/format";
import type { RagDocument } from "@/lib/types";
import { cn } from "@/lib/utils";

type BadgeVariant = "secondary" | "warning" | "nominal" | "critical";

function statusVariant(status: string): BadgeVariant {
  if (status === "ready") return "nominal";
  if (status === "failed") return "critical";
  return "warning";
}

function SortHeader({
  column,
  label,
  align = "left",
}: {
  column: Column<RagDocument, unknown>;
  label: string;
  align?: "left" | "right";
}) {
  const sorted = column.getIsSorted();
  const Icon = sorted === "asc" ? ArrowUp : sorted === "desc" ? ArrowDown : ArrowUpDown;
  return (
    <button
      type="button"
      onClick={column.getToggleSortingHandler()}
      className={cn(
        "inline-flex min-h-8 items-center gap-1 rounded-[2px] text-[11px] font-medium tracking-[0.08em] uppercase transition-colors duration-120 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-11",
        sorted ? "text-ink" : "text-ink-muted",
        align === "right" && "flex-row-reverse",
      )}
      aria-label={`Sort by ${label}`}
    >
      {label}
      <Icon
        className={cn("size-3", sorted ? "text-warning" : "text-ink-faint")}
        strokeWidth={1.5}
        aria-hidden="true"
      />
    </button>
  );
}

export interface DocsTableProps {
  documents: readonly RagDocument[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  now: number;
}

/** Indexed SOP documents with sortable columns. */
export function DocsTable({
  documents,
  loading,
  error,
  onRetry,
  now,
}: DocsTableProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: "created_at", desc: true }]);

  const columns = useMemo<ColumnDef<RagDocument>[]>(
    () => [
      {
        accessorKey: "title",
        header: ({ column }) => <SortHeader column={column} label="Document" />,
        cell: ({ row }) => {
          const doc = row.original;
          const flagged = doc.suspicious_chunk_count > 0;
          return (
            <div className="min-w-0 py-2 sm:py-1.5">
              <p className="truncate text-[13px] leading-snug font-medium text-ink" title={doc.title}>
                {doc.title}
              </p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-data text-[10px] text-ink-muted">
                {doc.source_filename ? (
                  <span className="max-w-52 truncate" title={doc.source_filename}>
                    {doc.source_filename}
                  </span>
                ) : null}
                <span title={`SHA-256 ${doc.checksum_sha256}`}>
                  sha {doc.checksum_sha256.slice(0, 8)}
                </span>
                <span className="sm:hidden">{doc.chunk_count} chunks</span>
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1 sm:hidden">
                <Badge variant={statusVariant(doc.status)}>{doc.status}</Badge>
                {flagged ? (
                  <Badge variant="critical">{doc.suspicious_chunk_count} flagged</Badge>
                ) : null}
              </div>
            </div>
          );
        },
      },
      {
        accessorKey: "status",
        header: ({ column }) => <SortHeader column={column} label="Status" />,
        cell: ({ row }) => (
          <Badge variant={statusVariant(row.original.status)}>{row.original.status}</Badge>
        ),
        meta: { className: "hidden sm:table-cell" },
      },
      {
        accessorKey: "page_count",
        header: ({ column }) => <SortHeader column={column} label="Pages" align="right" />,
        cell: ({ row }) => (
          <span className="font-mono-data text-[12px] text-ink-muted tabular-nums">
            {row.original.page_count != null ? formatNumber(row.original.page_count) : "—"}
          </span>
        ),
        meta: { className: "hidden text-right md:table-cell" },
      },
      {
        accessorKey: "chunk_count",
        header: ({ column }) => <SortHeader column={column} label="Chunks" align="right" />,
        cell: ({ row }) => (
          <span className="font-mono-data text-[12px] text-ink tabular-nums">
            {formatNumber(row.original.chunk_count)}
          </span>
        ),
        meta: { className: "hidden text-right sm:table-cell" },
      },
      {
        accessorKey: "suspicious_chunk_count",
        header: ({ column }) => <SortHeader column={column} label="Flagged" align="right" />,
        cell: ({ row }) => {
          const count = row.original.suspicious_chunk_count;
          return count > 0 ? (
            <Badge variant="critical">{count}</Badge>
          ) : (
            <span className="font-mono-data text-[12px] text-ink-faint tabular-nums">0</span>
          );
        },
        meta: { className: "hidden text-right lg:table-cell" },
      },
      {
        accessorKey: "created_at",
        header: ({ column }) => <SortHeader column={column} label="Uploaded" align="right" />,
        cell: ({ row }) => {
          const iso = row.original.created_at;
          return (
            <span
              className="font-mono-data text-[11px] whitespace-nowrap text-ink-muted tabular-nums"
              title={formatAge(iso, now)}
            >
              {formatDateTimeUtc(iso)}
            </span>
          );
        },
        meta: { className: "hidden text-right lg:table-cell" },
      },
    ],
    [now],
  );

  const totals = useMemo(
    () =>
      documents.reduce(
        (acc, doc) => ({
          chunks: acc.chunks + doc.chunk_count,
          flagged: acc.flagged + (doc.suspicious_chunk_count > 0 ? 1 : 0),
        }),
        { chunks: 0, flagged: 0 },
      ),
    [documents],
  );

  // TanStack Table keeps its own memoization; React Compiler skips this component.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: documents as RagDocument[],
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <section
      aria-label="Indexed SOP documents"
      className="flex min-w-0 flex-col rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline px-3.5 py-2.5">
        <BookOpenText className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Indexed documents</h2>
        <span className="font-mono-data text-[11px] text-ink-faint tabular-nums">
          {documents.length} {documents.length === 1 ? "document" : "documents"}
          {documents.length > 0
            ? ` · ${formatNumber(totals.chunks)} chunks${totals.flagged > 0 ? ` · ${totals.flagged} with flags` : ""}`
            : ""}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="ml-auto text-ink-muted"
          onClick={onRetry}
          disabled={loading}
          aria-label="Refresh documents"
        >
          <RefreshCw
            className={cn("size-3", loading && "animate-spin")}
            strokeWidth={1.5}
            aria-hidden="true"
          />
        </Button>
      </header>

      {error && documents.length > 0 ? (
        <p
          role="alert"
          className="border-b border-critical/30 bg-critical/[0.06] px-3.5 py-2 text-[12px] text-critical-ink"
        >
          Could not refresh documents: {error}
        </p>
      ) : null}

      {error && documents.length === 0 ? (
        <div className="flex flex-col items-start gap-2 px-4 py-6">
          <p role="alert" className="text-[12px] leading-relaxed text-critical-ink">
            Could not load SOP documents: {error}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            <RefreshCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            Retry
          </Button>
        </div>
      ) : loading && documents.length === 0 ? (
        <div className="space-y-2 p-3.5" aria-busy="true" aria-label="Loading documents">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={index} className="flex items-center gap-3 border-b border-hairline pb-2 last:border-b-0">
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-1/2" />
                <Skeleton className="h-2.5 w-1/3" />
              </div>
              <Skeleton className="h-3 w-12" />
              <Skeleton className="hidden h-3 w-10 sm:block" />
            </div>
          ))}
        </div>
      ) : documents.length === 0 ? (
        <div className="flex flex-col items-center px-4 py-8 text-center">
          <BookOpenText className="size-5 text-ink-faint" strokeWidth={1.5} aria-hidden="true" />
          <p className="mt-2 text-[13px] font-medium text-ink">No SOPs indexed yet</p>
          <p className="mt-1 max-w-sm text-[12px] leading-relaxed text-ink-muted">
            Upload a PDF above to give the triage agent SOP chunks to retrieve and cite. Dense
            embeddings use all-MiniLM-L6-v2 on CPU, so the first upload takes a few seconds.
          </p>
        </div>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-hairline">
                {table.getHeaderGroups()[0]?.headers.map((header) => {
                  const metaClass = (header.column.columnDef.meta as { className?: string } | undefined)
                    ?.className;
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      className={cn("h-8 bg-surface px-3.5 py-0 font-normal first:pl-3.5", metaClass)}
                    >
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row) => (
                <tr
                  key={row.id}
                  className="border-b border-hairline transition-colors duration-120 last:border-b-0 hover:bg-surface-raised"
                >
                  {row.getVisibleCells().map((cell) => {
                    const metaClass = (cell.column.columnDef.meta as { className?: string } | undefined)
                      ?.className;
                    return (
                      <td
                        key={cell.id}
                        className={cn(
                          "h-10 px-3.5 py-0 text-[12px] align-middle first:pl-3.5",
                          metaClass,
                        )}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="border-t border-hairline px-3.5 py-2 text-[11px] leading-relaxed text-ink-faint">
        Chunks are scanned for instruction-like patterns at ingest. A zero flag count means no
        pattern matched, not that the text is trusted.
      </p>
    </section>
  );
}
