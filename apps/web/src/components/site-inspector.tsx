"use client";

import { useMemo, useRef } from "react";
import {
  Download,
  ExternalLink,
  Loader2,
  MapPin,
  Play,
  RefreshCw,
  Target,
} from "lucide-react";
import CountUp from "@/components/CountUp";
import DecryptedText from "@/components/DecryptedText";
import SpotlightCard from "@/components/SpotlightCard";
import { RiskComparison } from "@/components/risk-comparison";
import { TriagePanel } from "@/components/triage-panel";
import { WeatherChart } from "@/components/weather-chart";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePrefersReducedMotion } from "@/hooks/use-media-query";
import {
  formatAge,
  formatCoordPair,
  formatDateTimeUtc,
  formatKm,
  formatNumber,
} from "@/lib/format";
import {
  hazardTone,
  nearestHazardToSite,
  riskToneFromClass,
  riskToneTextVar,
} from "@/lib/hazard";
import { riskClassLabel } from "@/lib/risk";
import type {
  AgentRunStatus,
  HazardEvent,
  RiskPrediction,
  Site,
  WeatherSnapshot,
} from "@/lib/types";
import { latestSnapshot } from "@/lib/weather";

function Metric({
  label,
  value,
  unit,
  decimals,
}: {
  label: string;
  value: number | null | undefined;
  unit: string;
  decimals: number;
}) {
  return (
    <div className="border-b border-hairline py-2.5 pr-3">
      <dt className="text-[11px] text-ink-muted">{label}</dt>
      <dd className="mt-1 flex items-baseline gap-1 font-mono-data">
        {typeof value === "number" && Number.isFinite(value) ? (
          <CountUp
            to={value}
            from={0}
            duration={0.55}
            decimals={decimals}
            trigger="view"
            className="text-[15px] leading-none text-ink tabular-nums"
          />
        ) : (
          <span className="text-[15px] leading-none text-ink-muted">—</span>
        )}
        <span className="text-[11px] text-ink-muted">{unit}</span>
      </dd>
    </div>
  );
}

function IconAction({
  label,
  onClick,
  disabled = false,
  busy = false,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          className="text-ink-muted"
        >
          {busy ? (
            <Loader2 className="animate-spin" strokeWidth={1.5} aria-hidden="true" />
          ) : (
            children
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

export interface SiteInspectorProps {
  site: Site;
  prediction: RiskPrediction | null;
  predictionLoading: boolean;
  weather: readonly WeatherSnapshot[];
  weatherLoading: boolean;
  weatherError: string | null;
  hazards: readonly HazardEvent[];
  hazardsError: string | null;
  now: number;
  canOperate: boolean;
  scoring: boolean;
  scoreError: string | null;
  ingesting: "weather" | "hazards" | "all" | null;
  onScoreRisk: () => void;
  onRefreshWeather: () => void;
  onIngestWeather: () => void;
  onRefreshHazards: () => void;
  onIngestHazards: () => void;
  onSyncAll: () => void;
  onRunSettled: (runId: string, status: AgentRunStatus) => void;
}

/**
 * Right-hand inspector for the selected site on /console.
 * Uses open matte surfaces and single-axis hairlines with a sticky action
 * footer so the triage trigger is never clipped below the fold.
 */
export function SiteInspector({
  site,
  prediction,
  predictionLoading,
  weather,
  weatherLoading,
  weatherError,
  hazards,
  hazardsError,
  now,
  canOperate,
  scoring,
  scoreError,
  ingesting,
  onScoreRisk,
  onRefreshWeather,
  onIngestWeather,
  onRefreshHazards,
  onIngestHazards,
  onSyncAll,
  onRunSettled,
}: SiteInspectorProps) {
  const reduceMotion = usePrefersReducedMotion();
  const triageSectionRef = useRef<HTMLElement>(null);
  const snapshot = useMemo(() => latestSnapshot(weather), [weather]);
  const nearest = useMemo(() => nearestHazardToSite(site, hazards), [site, hazards]);

  const tone = riskToneFromClass(prediction?.risk_class);
  const stateLabel = prediction ? riskClassLabel(prediction.risk_class) : "Unscored";
  const stateColor = riskToneTextVar(tone);
  const visibilityKm =
    snapshot?.visibility_m !== null &&
    snapshot?.visibility_m !== undefined &&
    snapshot.visibility_m >= 1000;
  const feedsEmpty = !snapshot && hazards.length === 0;

  const jumpToTriage = () => {
    triageSectionRef.current?.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start",
    });
    const input = triageSectionRef.current?.querySelector<HTMLInputElement>("input");
    input?.focus({ preventScroll: true });
  };

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex-1 px-5 py-5">
        {/* Header + subtle SpotlightCard active verdict readout */}
        <header className="border-b border-hairline pb-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-[11px] text-ink-muted">Selected site</p>
              <h2 className="mt-0.5 truncate text-[20px] leading-tight font-semibold tracking-[-0.02em] text-ink">
                {site.name}
              </h2>
              <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-muted">
                <span className="capitalize">{site.site_type.replace(/_/g, " ")}</span>
                <span className="text-ink-faint">·</span>
                <span className="font-mono-data text-[11px]">
                  {formatCoordPair(site.lat, site.lon, 3)}
                </span>
              </p>
            </div>

            <SpotlightCard
              intensity={0.05}
              spotlightColor={tone === "severe" ? "#d15959" : tone === "watch" ? "#e59a3c" : "#4ea8a0"}
              spotlightSize={160}
              borderGlow={0.12}
              flare={false}
              grain={0}
              theme="dark"
              className="shrink-0 rounded-[4px]! px-3! py-2! text-right"
              style={
                {
                  "--spotlight-card-surface": "var(--surface-sunken)",
                  "--spotlight-card-border": "var(--hairline)",
                  "--spotlight-card-shadow": "none",
                } as React.CSSProperties
              }
            >
              <p className="text-[10px] text-ink-muted">Risk verdict</p>
              <p
                className="mt-0.5 font-mono-data text-[15px] leading-none font-semibold"
                style={{ color: stateColor }}
              >
                <span className="sr-only">{stateLabel}</span>
                {reduceMotion ? (
                  <span aria-hidden="true">{stateLabel}</span>
                ) : (
                  <span aria-hidden="true">
                    <DecryptedText
                      key={stateLabel}
                      text={stateLabel}
                      animateOn="view"
                      speed={32}
                      maxIterations={12}
                      sequential
                      revealDirection="start"
                      useOriginalCharsOnly
                      loop={false}
                      className="font-mono-data"
                      encryptedClassName="opacity-45"
                    />
                  </span>
                )}
              </p>
              <p className="mt-1 font-mono-data text-[10px] text-ink-faint">
                {prediction ? `class ${prediction.risk_class}` : "unscored"}
              </p>
            </SpotlightCard>
          </div>

          {feedsEmpty && canOperate ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
              <p className="text-[12px] text-ink-muted">
                No live weather or hazard feeds stored yet.
              </p>
              <Button
                size="sm"
                onClick={onSyncAll}
                disabled={ingesting !== null}
              >
                {ingesting === "all" ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Download className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                )}
                {ingesting === "all" ? "Syncing…" : "Sync live feeds"}
              </Button>
            </div>
          ) : null}
        </header>

        {/* Weather telemetry — open matte layout with single-axis hairlines */}
        <section aria-labelledby="weather-now-heading" className="border-b border-hairline py-5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id="weather-now-heading" className="text-[13px] font-medium text-ink">
              Weather telemetry
            </h3>
            {snapshot ? (
              <span className="font-mono-data text-[11px] text-ink-muted">
                {formatDateTimeUtc(snapshot.observed_at)}
                {now > 0 ? ` · ${formatAge(snapshot.observed_at, now)}` : ""}
              </span>
            ) : null}
            <div className="ml-auto flex items-center gap-0.5">
              <IconAction
                label="Reload stored snapshots"
                onClick={onRefreshWeather}
                disabled={weatherLoading}
                busy={weatherLoading}
              >
                <RefreshCw strokeWidth={1.5} aria-hidden="true" />
              </IconAction>
              <IconAction
                label={
                  canOperate
                    ? "Fetch latest Open-Meteo forecast"
                    : "Operator role required to fetch weather"
                }
                onClick={onIngestWeather}
                disabled={!canOperate || ingesting !== null}
                busy={ingesting === "weather" || ingesting === "all"}
              >
                <Download strokeWidth={1.5} aria-hidden="true" />
              </IconAction>
            </div>
          </div>

          {weatherError ? (
            <p role="alert" className="mt-2 text-[12px] text-critical-ink">
              {weatherError}
            </p>
          ) : null}

          {weatherLoading && !snapshot ? (
            <div className="mt-3 grid grid-cols-3 gap-x-4 gap-y-2">
              {Array.from({ length: 6 }, (_, index) => (
                <div key={index} className="border-b border-hairline py-2.5">
                  <div className="h-2.5 w-12 rounded-[1px] bg-surface-raised" />
                  <div className="mt-2 h-4 w-16 rounded-[1px] bg-surface-raised" />
                </div>
              ))}
            </div>
          ) : snapshot ? (
            <dl className="mt-2 grid grid-cols-2 gap-x-5 sm:grid-cols-3">
              <Metric label="Temperature" value={snapshot.temp_c} unit="°C" decimals={1} />
              <Metric label="Wind" value={snapshot.wind_kmh} unit="km/h" decimals={1} />
              <Metric label="Gust" value={snapshot.wind_gust_kmh} unit="km/h" decimals={1} />
              <Metric label="Precipitation" value={snapshot.precip_mm} unit="mm" decimals={1} />
              <Metric label="Pressure" value={snapshot.pressure_hpa} unit="hPa" decimals={1} />
              <Metric
                label="Visibility"
                value={
                  snapshot.visibility_m === null
                    ? null
                    : visibilityKm
                      ? snapshot.visibility_m / 1000
                      : snapshot.visibility_m
                }
                unit={visibilityKm ? "km" : "m"}
                decimals={visibilityKm ? 1 : 0}
              />
            </dl>
          ) : (
            <p className="mt-3 text-[12px] leading-relaxed text-ink-muted">
              No weather snapshots stored for this site yet.
              {canOperate
                ? " Use Sync live feeds above or the download button to pull Open-Meteo data."
                : " An operator can fetch the forecast from here."}
            </p>
          )}

          {weather.length > 0 ? (
            <div className="mt-4">
              <WeatherChart snapshots={weather} />
            </div>
          ) : null}
        </section>

        {/* Risk score */}
        <section aria-labelledby="risk-comparison-heading" className="border-b border-hairline py-5">
          <h3 id="risk-comparison-heading" className="mb-3 text-[13px] font-medium text-ink">
            Model vs baseline risk
          </h3>
          <RiskComparison
            prediction={prediction}
            loading={predictionLoading}
            scoring={scoring}
            canScore={canOperate}
            onScore={onScoreRisk}
            error={scoreError}
            now={now > 0 ? now : undefined}
          />
        </section>

        {/* Nearest hazard */}
        <section aria-labelledby="nearest-hazard-heading" className="border-b border-hairline py-5">
          <div className="flex items-center gap-2">
            <h3 id="nearest-hazard-heading" className="text-[13px] font-medium text-ink">
              Nearest EONET hazard
            </h3>
            <span className="font-mono-data text-[11px] text-ink-faint">
              {hazards.length} loaded
            </span>
            <div className="ml-auto flex items-center gap-0.5">
              <IconAction
                label="Reload hazard events"
                onClick={onRefreshHazards}
                disabled={ingesting !== null}
              >
                <RefreshCw strokeWidth={1.5} aria-hidden="true" />
              </IconAction>
              <IconAction
                label={
                  canOperate
                    ? "Fetch open NASA EONET events"
                    : "Operator role required to fetch hazards"
                }
                onClick={onIngestHazards}
                disabled={!canOperate || ingesting !== null}
                busy={ingesting === "hazards" || ingesting === "all"}
              >
                <Download strokeWidth={1.5} aria-hidden="true" />
              </IconAction>
            </div>
          </div>

          {hazardsError ? (
            <p role="alert" className="mt-2 text-[12px] text-critical-ink">
              {hazardsError}
            </p>
          ) : null}

          {nearest ? (
            <div className="mt-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[13px] leading-snug font-medium text-ink">
                    {nearest.hazard.title ?? nearest.hazard.category}
                  </p>
                  <p className="mt-0.5 text-[11px] text-ink-muted">
                    {nearest.hazard.category.replace(/([A-Z])/g, " $1").trim().toLowerCase()} ·{" "}
                    {formatDateTimeUtc(nearest.hazard.occurred_at)}
                  </p>
                </div>
                <Badge
                  variant={hazardTone(nearest.hazard) === "severe" ? "critical" : "warning"}
                >
                  {nearest.hazard.severity !== null
                    ? `sev ${nearest.hazard.severity}`
                    : "n/a"}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-data text-[12px] text-ink">
                <span className="flex items-center gap-1.5">
                  <Target className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
                  {formatKm(nearest.distanceKm)}
                </span>
                <span className="flex items-center gap-1.5">
                  <MapPin className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
                  {formatNumber(nearest.centroid.lat, 2)}°, {formatNumber(nearest.centroid.lon, 2)}°
                </span>
                {nearest.hazard.source_url &&
                /^https?:\/\//i.test(nearest.hazard.source_url) ? (
                  <a
                    href={nearest.hazard.source_url}
                    target="_blank"
                    rel="noreferrer"
                    className="ml-auto inline-flex items-center gap-1 text-[11px] text-ink-muted underline-offset-4 hover:text-ink hover:underline"
                  >
                    Source
                    <ExternalLink className="size-3" strokeWidth={1.5} aria-hidden="true" />
                  </a>
                ) : null}
              </div>
            </div>
          ) : (
            <p className="mt-3 text-[12px] leading-relaxed text-ink-muted">
              {hazards.length === 0
                ? "No open NASA EONET hazard events loaded yet."
                : "Loaded EONET events carry no drawable geometry."}
            </p>
          )}
        </section>

        {/* Triage SSE trace */}
        <section ref={triageSectionRef} aria-labelledby="triage-heading" className="py-5">
          <div className="sr-only" id="triage-heading">
            Triage
          </div>
          <TriagePanel
            key={site.id}
            siteId={site.id}
            siteName={site.name}
            canRun={canOperate}
            onSettled={onRunSettled}
          />
        </section>
      </div>

      {/* Sticky footer keeps triage jump always visible, never clipped */}
      <footer className="sticky bottom-0 z-10 flex items-center justify-between gap-3 border-t border-hairline bg-surface/95 px-5 py-3 backdrop-blur-sm">
        <p className="truncate text-[11px] text-ink-muted">
          Mutating actions pause at the approval gate.
        </p>
        <Button type="button" size="sm" variant="outline" onClick={jumpToTriage} className="shrink-0">
          <Play className="size-3" strokeWidth={1.5} aria-hidden="true" />
          Triage
        </Button>
      </footer>
    </div>
  );
}
