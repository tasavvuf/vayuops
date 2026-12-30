"use client";

import { RotateCcw } from "lucide-react";
import ElasticSlider from "@/components/ElasticSlider";
import SpotlightCard from "@/components/SpotlightCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  isServerFusion,
  RRF_BOUNDS,
  SERVER_RRF_K,
  type RrfOptions,
} from "@/lib/rrf";

function formatWeight(value: number): string {
  return `x${value.toFixed(2)}`;
}

function EndMark({ children }: { children: React.ReactNode }) {
  return (
    <span className="font-mono-data text-[10px] text-ink-faint tabular-nums">{children}</span>
  );
}

export interface RrfControlsProps {
  options: RrfOptions;
  onChange: (next: RrfOptions) => void;
  onReset: () => void;
  /** Number of hybrid candidates currently available to re-rank. */
  candidateCount: number;
  movedCount: number;
  enabled: boolean;
}

const SLIDER_STYLE = {
  trackColor: "var(--hairline-strong)",
  rangeColor: "var(--warning)",
  thumbColor: "var(--warning)",
  contentColor: "var(--ink-muted)",
} as const;

/**
 * Local RRF preview controls for the hybrid column. These sliders never send
 * anything to the server; they re-score the candidates already retrieved.
 */
export function RrfControls({
  options,
  onChange,
  onReset,
  candidateCount,
  movedCount,
  enabled,
}: RrfControlsProps) {
  const serverFusion = isServerFusion(options);

  return (
    <SpotlightCard
      intensity={0.06}
      spotlightColor="#e59a3c"
      spotlightSize={320}
      softness={0.8}
      borderGlow={0.12}
      proximity={140}
      smoothing={0.2}
      flare={false}
      grain={0}
      theme="dark"
      className="rounded-[4px]! p-0!"
      style={
        {
          "--spotlight-card-surface": "var(--surface)",
          "--spotlight-card-border": "var(--hairline)",
          "--spotlight-card-shadow": "none",
        } as React.CSSProperties
      }
    >
      <div className="border-b border-hairline px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[13px] font-semibold text-ink">RRF preview</h3>
          {serverFusion ? (
            <Badge variant="nominal">server fusion</Badge>
          ) : (
            <Badge variant="warning">local preview</Badge>
          )}
          <span className="font-mono-data text-[11px] text-ink-faint tabular-nums">
            server k={SERVER_RRF_K}, weights 1.0 / 1.0
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onReset}
            disabled={serverFusion}
            className="ml-auto"
          >
            <RotateCcw className="size-3" strokeWidth={1.5} aria-hidden="true" />
            Reset to server
          </Button>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
          Re-rank the hybrid candidates the server already returned. Changes stay in this browser
          and never alter the server response.
        </p>
      </div>

      <div className="grid gap-x-6 gap-y-3 px-4 py-3.5 sm:grid-cols-3">
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <span className="label-caps">Fusion k</span>
            <span className="font-mono-data text-[10px] text-ink-faint tabular-nums">
              {RRF_BOUNDS.k.min}–{RRF_BOUNDS.k.max}
            </span>
          </div>
          <ElasticSlider
            value={options.k}
            startingValue={RRF_BOUNDS.k.min}
            maxValue={RRF_BOUNDS.k.max}
            isStepped
            stepSize={RRF_BOUNDS.k.step}
            onChange={(value) => onChange({ ...options, k: Math.round(value) })}
            formatValue={(value) => `${Math.round(value)}`}
            ariaLabel="RRF k constant"
            className="w-full!"
            thumb
            thickness={3}
            activeThickness={5}
            radius={2}
            leftIcon={<EndMark>{RRF_BOUNDS.k.min}</EndMark>}
            rightIcon={<EndMark>{RRF_BOUNDS.k.max}</EndMark>}
            disabled={!enabled}
            {...SLIDER_STYLE}
          />
          <p className="text-[11px] leading-snug text-ink-faint">
            Higher k flattens the gap between top and lower ranks.
          </p>
        </div>

        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <span className="label-caps">Dense weight</span>
            <span className="font-mono-data text-[10px] text-ink-faint tabular-nums">
              {RRF_BOUNDS.denseWeight.min}–{RRF_BOUNDS.denseWeight.max}
            </span>
          </div>
          <ElasticSlider
            value={options.denseWeight}
            startingValue={RRF_BOUNDS.denseWeight.min}
            maxValue={RRF_BOUNDS.denseWeight.max}
            isStepped
            stepSize={RRF_BOUNDS.denseWeight.step}
            onChange={(value) =>
              onChange({ ...options, denseWeight: Math.round(value * 20) / 20 })
            }
            formatValue={formatWeight}
            ariaLabel="Dense weight"
            className="w-full!"
            thumb
            thickness={3}
            activeThickness={5}
            radius={2}
            leftIcon={<EndMark>0</EndMark>}
            rightIcon={<EndMark>{RRF_BOUNDS.denseWeight.max}</EndMark>}
            disabled={!enabled}
            {...SLIDER_STYLE}
          />
          <p className="text-[11px] leading-snug text-ink-faint">
            Weight applied to the dense rank term 1 / (k + rank).
          </p>
        </div>

        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <span className="label-caps">Lexical weight</span>
            <span className="font-mono-data text-[10px] text-ink-faint tabular-nums">
              {RRF_BOUNDS.lexicalWeight.min}–{RRF_BOUNDS.lexicalWeight.max}
            </span>
          </div>
          <ElasticSlider
            value={options.lexicalWeight}
            startingValue={RRF_BOUNDS.lexicalWeight.min}
            maxValue={RRF_BOUNDS.lexicalWeight.max}
            isStepped
            stepSize={RRF_BOUNDS.lexicalWeight.step}
            onChange={(value) =>
              onChange({ ...options, lexicalWeight: Math.round(value * 20) / 20 })
            }
            formatValue={formatWeight}
            ariaLabel="Lexical weight"
            className="w-full!"
            thumb
            thickness={3}
            activeThickness={5}
            radius={2}
            leftIcon={<EndMark>0</EndMark>}
            rightIcon={<EndMark>{RRF_BOUNDS.lexicalWeight.max}</EndMark>}
            disabled={!enabled}
            {...SLIDER_STYLE}
          />
          <p className="text-[11px] leading-snug text-ink-faint">
            Weight applied to the lexical full-text rank term.
          </p>
        </div>
      </div>

      <p className="border-t border-hairline px-3.5 py-2 text-[11px] leading-relaxed text-ink-muted">
        {!enabled
          ? "Run a hybrid query to load candidates you can re-rank here."
          : serverFusion
            ? `${candidateCount} hybrid ${candidateCount === 1 ? "candidate" : "candidates"} in server order. Move a slider to preview different k or weights.`
            : `Local preview over ${candidateCount} retrieved ${candidateCount === 1 ? "chunk" : "chunks"}: ${movedCount} ${movedCount === 1 ? "row moved" : "rows moved"} versus the server order. Not sent to the server.`}
      </p>
    </SpotlightCard>
  );
}
