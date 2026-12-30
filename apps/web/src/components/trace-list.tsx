"use client";

import { useMemo } from "react";
import {
  BrainCircuit,
  Circle,
  CircleAlert,
  CircleCheck,
  Flag,
  Hand,
  Loader2,
  Play,
  Scissors,
  Search,
  ShieldAlert,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { HighlightedCode } from "@/components/highlighted-code";
import { describeTrace, traceToJson, type TraceTone, type TraceView } from "@/lib/trace";
import type { AgentTraceEvent } from "@/lib/types";
import { cn } from "@/lib/utils";

const ICONS: Record<string, LucideIcon> = {
  node_start: Play,
  node_end: CircleCheck,
  tool_call: Wrench,
  retrieval: Search,
  llm_call: BrainCircuit,
  llm_retry: BrainCircuit,
  llm_fallback: BrainCircuit,
  citation_filter: Scissors,
  action_guard: ShieldAlert,
  interrupt: Hand,
  approval: CircleCheck,
  final: Flag,
  error: CircleAlert,
};

const TONE_CLASS: Record<TraceTone, string> = {
  neutral: "text-ink-muted",
  nominal: "text-nominal",
  warning: "text-warning",
  critical: "text-critical-ink",
};

function TraceRow({ view }: { view: TraceView }) {
  const Icon = ICONS[view.type] ?? Circle;
  const details = view.details;
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger className="group/row w-full rounded-[2px] px-1 py-1 text-left hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus/50">
        <TraceLine className="min-w-0 flex-1">
          <TraceIcon className={TONE_CLASS[view.tone]}>
            <Icon strokeWidth={1.5} />
          </TraceIcon>
          <TraceTitle className="shrink-0 font-medium text-ink">{view.title}</TraceTitle>
          {view.summary ? (
            <span className="min-w-0 flex-1 truncate text-[12px] text-ink-muted">
              {view.summary}
            </span>
          ) : (
            <span className="flex-1" />
          )}
          <TraceDescription className="shrink-0 pl-2 text-ink-faint">
            #{view.seq}
          </TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="ml-3 border-hairline pl-3">
        <dl className="grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
          <dt className="label-caps pt-0.5">Type</dt>
          <dd className="font-mono-data text-ink-muted">
            {view.type} · {view.typeLabel}
          </dd>
          {details
            .filter((row) => row.label !== "Event" && row.label !== "Seq")
            .map((row) => (
              <div key={`${view.seq}-${row.label}`} className="contents">
                <dt className="label-caps pt-0.5">{row.label}</dt>
                <dd className="font-mono-data break-words text-ink">{row.value}</dd>
              </div>
            ))}
        </dl>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** Live or historical agent trace. Rows expand for raw fields; JSON is at the bottom. */
export function TraceList({
  events,
  active = false,
  showRaw = true,
  maxRawHeightClass = "max-h-48",
  className,
}: {
  events: readonly AgentTraceEvent[];
  active?: boolean;
  showRaw?: boolean;
  maxRawHeightClass?: string;
  className?: string;
}) {
  const views = useMemo(() => describeTrace(events), [events]);
  const raw = useMemo(() => traceToJson(events), [events]);

  if (events.length === 0 && !active) {
    return (
      <p className={cn("rounded-[2px] border border-dashed border-hairline px-3 py-4 text-[12px] text-ink-muted", className)}>
        No trace events yet.
      </p>
    );
  }

  return (
    <div className={cn("min-w-0 space-y-3", className)}>
      <Trace aria-label="Agent trace">
        {views.map((view) => (
          <TraceRow key={view.seq} view={view} />
        ))}
        {active ? (
          <TraceLine status="running" className="px-1 py-1">
            <TraceIcon className="text-warning">
              <Loader2 className="animate-spin" strokeWidth={1.5} />
            </TraceIcon>
            <TraceTitle>Streaming trace…</TraceTitle>
          </TraceLine>
        ) : null}
      </Trace>

      {showRaw && events.length > 0 ? (
        <HighlightedCode
          code={raw.text}
          language="json"
          title={
            raw.omitted ? "Raw trace JSON (latest events; earlier omitted)" : "Raw trace JSON"
          }
          className="min-w-0"
          contentClassName={maxRawHeightClass}
        />
      ) : null}
    </div>
  );
}
