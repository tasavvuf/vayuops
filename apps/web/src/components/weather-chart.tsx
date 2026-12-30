"use client";

import { useMemo } from "react";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatNumber } from "@/lib/format";
import type { WeatherSnapshot } from "@/lib/types";
import { weatherSeries, type WeatherSeriesPoint } from "@/lib/weather";

const TICK = {
  fill: "var(--ink-muted)",
  fontSize: 10,
  fontFamily: "var(--font-jetbrains-mono)",
};

function ChartTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: WeatherSeriesPoint }>;
}) {
  const point = active ? payload?.[0]?.payload : undefined;
  if (!point) return null;
  return (
    <div className="rounded-[2px] border border-hairline-strong bg-surface px-2.5 py-2 text-[11px] shadow-[0_4px_12px_rgba(0,0,0,0.35)]">
      <p className="font-mono-data text-ink-muted">{point.fullLabel}</p>
      <dl className="mt-1.5 grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5">
        <dt className="text-ink-muted">Wind</dt>
        <dd className="font-mono-data text-right text-nominal">
          {point.wind === null ? "—" : `${formatNumber(point.wind, 1)} km/h`}
        </dd>
        <dt className="text-ink-muted">Gust</dt>
        <dd className="font-mono-data text-right text-warning">
          {point.gust === null ? "—" : `${formatNumber(point.gust, 1)} km/h`}
        </dd>
        <dt className="text-ink-muted">Rain</dt>
        <dd className="font-mono-data text-right text-ink">
          {point.precip === null ? "—" : `${formatNumber(point.precip, 1)} mm`}
        </dd>
      </dl>
    </div>
  );
}

/** 24-point wind, gust, and rain strip for one site. */
export function WeatherChart({ snapshots }: { snapshots: readonly WeatherSnapshot[] }) {
  const data = useMemo(() => weatherSeries(snapshots, 24), [snapshots]);

  if (data.length === 0) {
    return (
      <div className="flex h-36 items-center justify-center rounded-[2px] border border-dashed border-hairline px-3 text-center text-[12px] text-ink-muted">
        No weather snapshots for this site yet. Ingest weather from the gateway first.
      </div>
    );
  }

  const first = data[0];
  const last = data[data.length - 1];
  const peakGust = data.reduce<number | null>(
    (peak, point) =>
      point.gust === null ? peak : peak === null ? point.gust : Math.max(peak, point.gust),
    null,
  );
  const summary =
    `Wind and gust in km/h, rain in mm, ${data.length} points from ${first.label} to ` +
    `${last.label} UTC. Peak gust ${peakGust === null ? "not reported" : `${formatNumber(peakGust, 1)} km/h`}.`;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-muted">
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-3 bg-nominal" aria-hidden="true" />
          Wind
        </span>
        <span className="flex items-center gap-1.5">
          <span
            className="h-0.5 w-3 bg-warning [background-image:repeating-linear-gradient(90deg,var(--warning)_0_2px,transparent_2px_4px)]"
            aria-hidden="true"
          />
          Gust
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 bg-nominal/40" aria-hidden="true" />
          Rain
        </span>
        <span className="ml-auto font-mono-data text-[10px] text-ink-faint">
          {first.label}–{last.label} UTC · {data.length} pts
        </span>
      </div>
      <div className="h-36 w-full" role="img" aria-label={summary}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={{ top: 4, right: 2, bottom: 0, left: -18 }}>
            <CartesianGrid stroke="var(--hairline)" vertical={false} />
            <XAxis
              dataKey="label"
              tick={TICK}
              tickLine={false}
              axisLine={{ stroke: "var(--hairline)" }}
              interval="preserveStartEnd"
              minTickGap={26}
            />
            <YAxis
              yAxisId="wind"
              tick={TICK}
              tickLine={false}
              axisLine={false}
              width={42}
              domain={[0, "auto"]}
              tickFormatter={(value: number) => String(Math.round(value))}
            />
            <YAxis yAxisId="rain" orientation="right" hide domain={[0, "auto"]} />
            <Tooltip
              cursor={{ stroke: "var(--hairline-strong)", strokeWidth: 1 }}
              content={<ChartTooltip />}
            />
            <Bar
              yAxisId="rain"
              dataKey="precip"
              fill="var(--nominal)"
              fillOpacity={0.28}
              barSize={4}
              isAnimationActive={false}
            />
            <Line
              yAxisId="wind"
              type="monotone"
              dataKey="wind"
              stroke="var(--nominal)"
              strokeWidth={1.5}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            <Line
              yAxisId="wind"
              type="monotone"
              dataKey="gust"
              stroke="var(--warning)"
              strokeWidth={1.5}
              strokeDasharray="4 3"
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
