"use client";

import { useCallback, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { Crosshair as CrosshairIcon } from "lucide-react";
import Crosshair from "@/components/Crosshair";
import { useCssColors } from "@/hooks/use-css-colors";
import { formatCoordPair } from "@/lib/format";
import {
  formatLatTick,
  formatLonTick,
  fractionToLatLon,
  LAT_TICKS,
  latLonToPercent,
  LON_TICKS,
  nudgeLatLon,
} from "@/lib/onboarding";
import { cn } from "@/lib/utils";

export interface CoordinatePadProps {
  lat: number;
  lon: number;
  disabled?: boolean;
  onChange: (next: { lat: number; lon: number }) => void;
}

/**
 * Equirectangular coordinate pad with a scoped React Bits Crosshair overlay.
 * Click or drag to drop the site pin; arrow keys nudge 1° (Shift for 0.1°).
 */
export function CoordinatePad({ lat, lon, disabled = false, onChange }: CoordinatePadProps) {
  const padRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const colors = useCssColors("--warning");

  const valid = Number.isFinite(lat) && Number.isFinite(lon);
  const pin = valid ? latLonToPercent(lat, lon) : { left: 50, top: 50 };

  const updateFromClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      const element = padRef.current;
      if (!element || disabled) return;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const fx = (clientX - rect.left) / rect.width;
      const fy = (clientY - rect.top) / rect.height;
      onChange(fractionToLatLon(fx, fy));
    },
    [disabled, onChange],
  );

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || (event.pointerType === "mouse" && event.button !== 0)) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    updateFromClientPoint(event.clientX, event.clientY);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || disabled) return;
    updateFromClientPoint(event.clientX, event.clientY);
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = event.shiftKey ? 0.1 : 1;
    const baseLat = valid ? lat : 0;
    const baseLon = valid ? lon : 0;
    let delta: [number, number] | null = null;
    if (event.key === "ArrowUp") delta = [step, 0];
    else if (event.key === "ArrowDown") delta = [-step, 0];
    else if (event.key === "ArrowRight") delta = [0, step];
    else if (event.key === "ArrowLeft") delta = [0, -step];
    if (!delta) return;
    event.preventDefault();
    onChange(nudgeLatLon(baseLat, baseLon, delta[0], delta[1]));
  };

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="label-caps flex items-center gap-1.5">
          <CrosshairIcon className="size-3 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
          Coordinate pad
        </span>
        <span className="font-mono-data text-[11px] text-ink-muted tabular-nums">
          {valid ? formatCoordPair(lat, lon, 3) : "Enter coordinates or click pad"}
        </span>
      </div>

      <div
        ref={padRef}
        role="group"
        tabIndex={disabled ? -1 : 0}
        aria-label="Equirectangular coordinate pad. Click, drag, or use arrow keys to place the site pin."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
        className={cn(
          "relative isolate aspect-[2/1] w-full overflow-hidden rounded-[4px] border border-hairline bg-surface-sunken select-none focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/25",
          disabled ? "cursor-not-allowed opacity-60" : "cursor-crosshair touch-none",
        )}
      >
        {/* Static graticule in SVG so coordinates stay crisp at every viewport width. */}
        <svg
          viewBox="0 0 360 180"
          preserveAspectRatio="none"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full"
        >
          {LON_TICKS.map((tick) => {
            const x = tick + 180;
            const isPrime = tick === 0;
            return (
              <line
                key={`lon-${tick}`}
                x1={x}
                y1={0}
                x2={x}
                y2={180}
                stroke={isPrime ? "var(--hairline-strong)" : "var(--hairline)"}
                strokeWidth={isPrime ? 0.9 : 0.6}
                strokeDasharray={isPrime ? undefined : "2 3"}
              />
            );
          })}
          {LAT_TICKS.map((tick) => {
            const y = 90 - tick;
            const isEquator = tick === 0;
            return (
              <line
                key={`lat-${tick}`}
                x1={0}
                y1={y}
                x2={360}
                y2={y}
                stroke={isEquator ? "var(--hairline-strong)" : "var(--hairline)"}
                strokeWidth={isEquator ? 0.9 : 0.6}
                strokeDasharray={isEquator ? undefined : "2 3"}
              />
            );
          })}
        </svg>

        {/* Axis tick labels positioned along the top and left edges. */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          {LON_TICKS.map((tick) => (
            <span
              key={`lon-lbl-${tick}`}
              style={{ left: `${((tick + 180) / 360) * 100}%` }}
              className="absolute top-1.5 -translate-x-1/2 font-mono-data text-[9px] text-ink-faint tabular-nums"
            >
              {formatLonTick(tick)}
            </span>
          ))}
          {LAT_TICKS.map((tick) => (
            <span
              key={`lat-lbl-${tick}`}
              style={{ top: `${((90 - tick) / 180) * 100}%` }}
              className="absolute left-1.5 -translate-y-1/2 font-mono-data text-[9px] text-ink-faint tabular-nums"
            >
              {formatLatTick(tick)}
            </span>
          ))}
        </div>

        {/* Selected site pin; Crosshair brackets lock onto this element on hover. */}
        {valid ? (
          <div
            data-crosshair-target
            aria-hidden="true"
            style={{ left: `${pin.left}%`, top: `${pin.top}%` }}
            className="pointer-events-none absolute z-10 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center"
          >
            <span className="absolute size-5 rounded-full border border-warning/45 bg-warning/10" />
            <span className="relative size-2 rounded-full border border-ink bg-warning" />
          </div>
        ) : null}

        {!disabled && colors?.["--warning"] ? (
          <Crosshair
            containerRef={padRef}
            color={colors["--warning"]}
            thickness={1}
            opacity={0.55}
            lineStyle="dashed"
            gap={8}
            fade={0}
            smoothing={0.22}
            showCoordinates={false}
            targetEffect="lock"
            targetSelector="[data-crosshair-target]"
            clickPulse
            hideCursor={false}
            blendMode="normal"
          />
        ) : null}

        <span className="pointer-events-none absolute right-2 bottom-1.5 z-10 rounded-[2px] border border-hairline bg-surface/90 px-1.5 py-0.5 font-mono-data text-[9px] text-ink-faint">
          EQUIRECTANGULAR · WGS84
        </span>
      </div>

      <p className="text-[11px] leading-relaxed text-ink-muted">
        Click or drag to place the pin, or focus the pad and use arrow keys (Shift for 0.1°). Use
        the latitude and longitude fields for exact numbers.
      </p>
    </div>
  );
}
