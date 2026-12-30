"use client";

import { useMemo } from "react";
import { Inbox, RefreshCw } from "lucide-react";
import AnimatedList, {
  type AnimatedListEntry,
  type AnimatedListItem,
} from "@/components/AnimatedList";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { RUN_STATUS_LABELS, runStatusTone } from "@/lib/decisions";
import { formatAge } from "@/lib/format";
import type { AgentRunListItem } from "@/lib/types";
import { cn } from "@/lib/utils";

export type QueueMode = "awaiting" | "history";

type BadgeVariant = "secondary" | "warning" | "nominal" | "critical" | "outline";

function severityVariant(severity: string | null): BadgeVariant {
  switch (severity) {
    case "critical":
      return "critical";
    case "high":
      return "warning";
    case "moderate":
      return "outline";
    default:
      return "secondary";
  }
}

function statusVariant(status: AgentRunListItem["status"]): BadgeVariant {
  const tone = runStatusTone(status);
  if (tone === "warning") return "warning";
  if (tone === "nominal") return "nominal";
  if (tone === "critical") return "critical";
  return "secondary";
}

export interface QueueListProps {
  mode: QueueMode;
  onModeChange: (mode: QueueMode) => void;
  awaiting: readonly AgentRunListItem[];
  history: readonly AgentRunListItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  siteNames: ReadonlyMap<string, string>;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  now: number;
}

function siteLabel(run: AgentRunListItem, siteNames: ReadonlyMap<string, string>): string {
  if (run.site_id) {
    const name = siteNames.get(run.site_id);
    if (name) return name;
  }
  return run.site_id ? `Site ${run.site_id.slice(0, 8)}` : "Unassigned site";
}

/** Left rail of the approval queue: awaiting drafts and recent decisions. */
export function QueueList({
  mode,
  onModeChange,
  awaiting,
  history,
  selectedId,
  onSelect,
  siteNames,
  loading,
  error,
  onRetry,
  now,
}: QueueListProps) {
  const runs = mode === "awaiting" ? awaiting : history;

  const items = useMemo<AnimatedListItem[]>(
    () => runs.map((run) => ({ id: run.id, title: siteLabel(run, siteNames) })),
    [runs, siteNames],
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="shrink-0 space-y-2.5 border-b border-hairline px-3 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex rounded-[2px] border border-hairline bg-surface-sunken p-[3px]" role="tablist" aria-label="Queue filter">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "awaiting"}
              onClick={() => onModeChange("awaiting")}
              className={cn(
                "flex h-8 items-center gap-1.5 rounded-[2px] px-2.5 text-[12px] transition-colors duration-120",
                mode === "awaiting"
                  ? "bg-surface-raised text-ink"
                  : "text-ink-muted hover:text-ink",
              )}
            >
              Awaiting
              <span className="font-mono-data text-[11px] text-warning tabular-nums">
                {awaiting.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "history"}
              onClick={() => onModeChange("history")}
              className={cn(
                "flex h-8 items-center gap-1.5 rounded-[2px] px-2.5 text-[12px] transition-colors duration-120",
                mode === "history"
                  ? "bg-surface-raised text-ink"
                  : "text-ink-muted hover:text-ink",
              )}
            >
              History
              <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
                {history.length}
              </span>
            </button>
          </div>
        </div>
        <p className="font-mono-data text-[10px] tracking-[0.04em] text-ink-faint uppercase">
          J / K move · A approve · E edit · R reject
        </p>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {error ? (
          <div className="flex flex-col items-start gap-2 p-4">
            <p role="alert" className="text-[12px] leading-relaxed text-critical-ink">
              Could not load runs: {error}
            </p>
            <Button variant="outline" size="sm" onClick={onRetry}>
              <RefreshCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              Retry
            </Button>
          </div>
        ) : loading && runs.length === 0 ? (
          <div className="space-y-2 p-3" aria-busy="true" aria-label="Loading queue">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} className="rounded-[2px] border border-hairline p-3">
                <Skeleton className="h-3.5 w-2/3" />
                <Skeleton className="mt-2 h-3 w-full" />
                <Skeleton className="mt-2 h-2.5 w-1/2" />
              </div>
            ))}
          </div>
        ) : runs.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center px-5 py-10 text-center">
            <Inbox className="size-5 text-ink-faint" strokeWidth={1.5} aria-hidden="true" />
            <p className="mt-2 text-[13px] font-medium text-ink">
              {mode === "awaiting" ? "No drafts waiting" : "No decided runs yet"}
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
              {mode === "awaiting"
                ? "When a triage run proposes a mutating action it pauses here for review."
                : "Approved, edited, and rejected runs show up here with their receipts."}
            </p>
          </div>
        ) : (
          <AnimatedList
            items={items}
            initialSelectedIndex={-1}
            enableArrowNavigation={false}
            selectOnHover={false}
            animation="slide"
            animateOnce
            stagger={0.03}
            frame={false}
            radius={2}
            gap={4}
            width="100%"
            maxHeight="100%"
            accentColor="var(--warning)"
            theme="dark"
            displayScrollbar
            fadeSize={24}
            className="flex h-full min-h-0 flex-1 flex-col"
            itemClassName="rounded-[2px]! bg-none! bg-surface! pointer-coarse:min-h-11"
            onItemSelect={(_item, index) => {
              const run = runs[index];
              if (run) onSelect(run.id);
            }}
            renderItem={(item, index) => {
              const run = runs[index];
              const entry = item as AnimatedListEntry;
              if (!run) return null;
              const selected = run.id === selectedId;
              const mutating = run.proposed_actions.filter(
                (action) => action.side_effect === "mutating",
              ).length;
              const badge =
                mode === "awaiting" ? (
                  <Badge variant={severityVariant(run.severity)}>
                    {run.severity ?? "unrated"}
                  </Badge>
                ) : (
                  <Badge variant={statusVariant(run.status)}>
                    {RUN_STATUS_LABELS[run.status]}
                  </Badge>
                );
              return (
                <>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none absolute inset-0 rounded-[2px] ring-1 ring-inset transition-colors duration-120",
                      selected ? "ring-warning/70" : "ring-transparent",
                    )}
                  />
                  {selected ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-full bg-warning"
                    />
                  ) : null}
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] leading-tight font-medium text-ink">
                        {String(entry.title ?? "")}
                      </span>
                      {badge}
                    </span>
                    <span className="truncate text-[11px] leading-snug text-ink-muted">
                      {run.summary?.trim() ||
                        (run.status === "awaiting_approval"
                          ? "Draft is ready for review."
                          : "No summary recorded.")}
                    </span>
                    <span className="flex items-center gap-1.5 font-mono-data text-[10px] text-ink-faint tabular-nums">
                      <span>{formatAge(run.created_at, now)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{run.proposed_actions.length} actions</span>
                      {mutating > 0 ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-warning">{mutating} mutating</span>
                        </>
                      ) : null}
                      <span className="ml-auto hidden truncate sm:inline">
                        {run.id.slice(0, 8)}
                      </span>
                    </span>
                  </span>
                </>
              );
            }}
          />
        )}
      </div>
    </div>
  );
}
