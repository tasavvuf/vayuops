"use client";

import { useMemo } from "react";
import {
  Download,
  ExternalLink,
  Loader2,
  MapPin,
  RefreshCw,
  Target,
} from "lucide-react";
import CountUp from "@/components/CountUp";
import DecryptedText from "@/components/DecryptedText";
import { RiskComparison } from "@/components/risk-comparison";
import { TriagePanel } from "@/components/triage-panel";
import { WeatherChart } from "@/components/weather-chart";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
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
    <div className="bg-surface px-2.5 py-2">
      <dt className="label-caps">{label}</dt>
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

function toneBadgeVariant(tone: ReturnType<typeof riskToneFromClass>) {
  if (tone === "nominal") return "nominal" as const;
  if (tone === "watch") return "warning" as const;
  if (tone === "severe") return "critical" as const;
  return "secondary" as const;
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
  ingesting: "weather" | "hazards" | null;
  onScoreRisk: () => void;
  onRefreshWeather: () => void;
  onIngestWeather: () => void;
  onRefreshHazards: () => void;
  onIngestHazards: () => void;
  onRunSettled: (runId: string, status: AgentRunStatus) => void;
}

/** Right-hand inspector for the selected site on the dispatch map. */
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
  onRunSettled,
}: SiteInspectorProps) {
  const reduceMotion = usePrefersReducedMotion();
  const snapshot = useMemo(() => latestSnapshot(weather), [weather]);
  const nearest = useMemo(() => nearestHazardToSite(site, hazards), [site, hazards]);

  const tone = riskToneFromClass(prediction?.risk_class);
  const stateLabel = prediction ? riskClassLabel(prediction.risk_class) : "Unscored";
  const stateColor = riskToneTextVar(tone);
  const visibilityKm =
    snapshot?.visibility_m !== null && snapshot?.visibility_m !== undefined && snapshot.visibility_m >= 1000;

  return (
    <div className="px-4 py-4 sm:px-5">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="label-caps">Selected site</p>
          <h2 className="mt-1 truncate text-[18px] leading-tight font-semibold tracking-[-0.01em] text-ink">
            {site.name}
          </h2>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-data text-[11px] text-ink-muted">
            <span>{site.site_type.replace(/_/g, " ")}</span>
            <span className="text-ink-faint">·</span>
            <span>{formatCoordPair(site.lat, site.lon, 3)}</span>
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="label-caps">Risk state</p>
          <p
            className="mt-1 font-mono-data text-[15px] leading-none font-semibold tracking-[0.06em]"
            style={{ color: stateColor }}
          >
            <span className="sr-only">{stateLabel}</span>
            {reduceMotion ? (
              <span aria-hidden="true">{stateLabel.toUpperCase()}</span>
            ) : (
              <span aria-hidden="true">
                <DecryptedText
                  key={stateLabel}
                  text={stateLabel.toUpperCase()}
                  animateOn="view"
                  speed={30}
                  maxIterations={14}
                  sequential
                  revealDirection="start"
                  useOriginalCharsOnly
                  characters="ABCDEFGHIJKLMNOPQRSTUVWXYZ"
                  className="font-mono-data"
                  encryptedClassName="opacity-45"
                />
              </span>
            )}
          </p>
          <p className="mt-1 font-mono-data text-[10px] text-ink-faint">
            {prediction ? `class ${prediction.risk_class}` : "no prediction"}
          </p>
        </div>
      </header>

      <Separator className="my-4 bg-hairline" />

      <section aria-labelledby="weather-now-heading">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id="weather-now-heading" className="label-caps">
            Weather now
          </h3>
          {snapshot ? (
            <span className="font-mono-data text-[11px] text-ink-muted">
              {formatDateTimeUtc(snapshot.observed_at)} · {formatAge(snapshot.observed_at, now)}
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
                  ? "Fetch latest Open-Meteo forecast for this site"
                  : "Operator role required to fetch weather"
              }
              onClick={onIngestWeather}
              disabled={!canOperate || ingesting !== null}
              busy={ingesting === "weather"}
            >
              <Download strokeWidth={1.5} aria-hidden="true" />
            </IconAction>
          </div>
        </div>

        {weatherError ? (
          <p
            role="alert"
            className="mt-2 rounded-[2px] border border-critical/40 bg-critical/10 px-2.5 py-1.5 text-[12px] text-critical-ink"
          >
            {weatherError}
          </p>
        ) : null}

        {weatherLoading && !snapshot ? (
          <div className="mt-3 grid grid-cols-2 gap-px overflow-hidden rounded-[2px] border border-hairline bg-hairline sm:grid-cols-3">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="bg-surface px-2.5 py-2">
                <div className="h-2.5 w-14 rounded-[1px] bg-surface-raised" />
                <div className="mt-2 h-4 w-20 rounded-[1px] bg-surface-raised" />
              </div>
            ))}
          </div>
        ) : snapshot ? (
          <dl className="mt-3 grid grid-cols-2 gap-px overflow-hidden rounded-[2px] border border-hairline bg-hairline sm:grid-cols-3">
            <Metric label="Temp" value={snapshot.temp_c} unit="°C" decimals={1} />
            <Metric label="Wind" value={snapshot.wind_kmh} unit="km/h" decimals={1} />
            <Metric label="Gust" value={snapshot.wind_gust_kmh} unit="km/h" decimals={1} />
            <Metric label="Rain" value={snapshot.precip_mm} unit="mm" decimals={1} />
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
          <p className="mt-3 rounded-[2px] border border-dashed border-hairline px-3 py-3 text-[12px] leading-relaxed text-ink-muted">
            No weather snapshots stored for this site yet.
            {canOperate
              ? " Use the download button to pull the Open-Meteo forecast."
              : " An operator can fetch the forecast from here."}
          </p>
        )}

        {weather.length > 0 ? (
          <div className="mt-4">
            <p className="label-caps mb-2">Weather window · latest {Math.min(weather.length, 24)} stored points</p>
            <WeatherChart snapshots={weather} />
          </div>
        ) : null}
      </section>

      <Separator className="my-4 bg-hairline" />

      <section aria-labelledby="risk-comparison-heading">
        <div className="mb-3 flex items-center gap-2">
          <h3 id="risk-comparison-heading" className="label-caps">
            Risk score · model vs baseline
          </h3>
          <Badge variant={toneBadgeVariant(tone)} className="ml-auto">
            {stateLabel}
          </Badge>
        </div>
        <RiskComparison
          prediction={prediction}
          loading={predictionLoading}
          scoring={scoring}
          canScore={canOperate}
          onScore={onScoreRisk}
          error={scoreError}
          now={now}
        />
      </section>

      <Separator className="my-4 bg-hairline" />

      <section aria-labelledby="nearest-hazard-heading">
        <div className="flex items-center gap-2">
          <h3 id="nearest-hazard-heading" className="label-caps">
            Nearest EONET hazard
          </h3>
          <span className="font-mono-data text-[11px] text-ink-muted">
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
                  ? "Fetch open events from NASA EONET"
                  : "Operator role required to fetch hazards"
              }
              onClick={onIngestHazards}
              disabled={!canOperate || ingesting !== null}
              busy={ingesting === "hazards"}
            >
              <Download strokeWidth={1.5} aria-hidden="true" />
            </IconAction>
          </div>
        </div>

        {hazardsError ? (
          <p
            role="alert"
            className="mt-2 rounded-[2px] border border-critical/40 bg-critical/10 px-2.5 py-1.5 text-[12px] text-critical-ink"
          >
            {hazardsError}
          </p>
        ) : null}

        {nearest ? (
          <div className="mt-3 rounded-[2px] border border-hairline bg-surface-sunken p-3">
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
                  : "severity n/a"}
              </Badge>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-data text-[12px] text-ink">
              <span className="flex items-center gap-1.5">
                <Target className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
                {formatKm(nearest.distanceKm)} from site
              </span>
              <span className="flex items-center gap-1.5">
                <MapPin className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
                {formatNumber(nearest.centroid.lat, 2)}°, {formatNumber(nearest.centroid.lon, 2)}°
              </span>
              {nearest.hazard.closed_at ? (
                <Badge variant="secondary">closed</Badge>
              ) : (
                <span className="text-[11px] text-ink-muted">open event</span>
              )}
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
            <p className="mt-2 text-[11px] text-ink-faint">
              Distance is measured to the hazard geometry centroid, not the nearest edge.
            </p>
          </div>
        ) : (
          <p className="mt-3 rounded-[2px] border border-dashed border-hairline px-3 py-3 text-[12px] leading-relaxed text-ink-muted">
            {hazards.length === 0
              ? "No hazard events loaded. An operator can fetch open NASA EONET events."
              : "None of the loaded EONET events carry drawable geometry."}
          </p>
        )}
      </section>

      <Separator className="my-4 bg-hairline" />

      <section aria-labelledby="triage-heading">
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
  );
}
