"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2, MapPin, RefreshCw, RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Group, Panel, Separator } from "react-resizable-panels";
import { RUNS_CHANGED_EVENT } from "@/components/app-shell";
import { useAuth, roleAtLeast } from "@/components/auth-provider";
import { SiteInspector } from "@/components/site-inspector";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useNowSeconds } from "@/hooks/use-now";
import { errorMessage } from "@/lib/api";
import { formatUtc } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { riskToneFromClass, riskToneVar } from "@/lib/hazard";
import { latestPredictionsBySite, riskClassBySite } from "@/lib/risk";
import type {
  AgentRunStatus,
  HazardEvent,
  RiskClass,
  RiskPrediction,
  Site,
  WeatherSnapshot,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const DispatchMap = dynamic(() => import("@/components/dispatch-map"), {
  ssr: false,
  loading: () => (
    <div className="hairline-grid flex h-full items-center justify-center">
      <span className="rounded-[2px] border border-hairline bg-surface px-3 py-1.5 font-mono-data text-[11px] tracking-[0.06em] text-ink-muted uppercase">
        Loading dispatch map…
      </span>
    </div>
  ),
});

const HAZARD_LIMIT = 200;
const PREDICTION_LIMIT = 200;
const WEATHER_LIMIT = 24;

interface WeatherState {
  siteId: string | null;
  rows: WeatherSnapshot[];
  loading: boolean;
  error: string | null;
}

const EMPTY_WEATHER: WeatherState = {
  siteId: null,
  rows: [],
  loading: false,
  error: null,
};

function MapLoadingPanel() {
  return (
    <div className="hairline-grid flex h-full min-h-48 items-center justify-center">
      <div className="flex items-center gap-2 rounded-[2px] border border-hairline bg-surface px-3 py-2 text-[12px] text-ink-muted">
        <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
        Loading sites and map…
      </div>
    </div>
  );
}

function SiteStrip({
  sites,
  riskBySite,
  selectedSiteId,
  onSelect,
  onRefresh,
  refreshing,
  lastLoadedAt,
}: {
  sites: readonly Site[];
  riskBySite: ReadonlyMap<string, RiskClass | null>;
  selectedSiteId: string | null;
  onSelect: (siteId: string) => void;
  onRefresh: () => void;
  refreshing: boolean;
  lastLoadedAt: number | null;
}) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-hairline bg-surface pr-2 pl-2">
      <div
        className="scrollbar-thin site-strip-fade flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1.5 pr-6"
        role="group"
        aria-label="Monitored sites"
      >
        {sites.map((site) => {
          const active = site.id === selectedSiteId;
          const tone = riskToneFromClass(riskBySite.get(site.id) ?? null);
          return (
            <button
              key={site.id}
              type="button"
              onClick={() => onSelect(site.id)}
              aria-pressed={active}
              title={`${site.name} (${site.site_type.replace(/_/g, " ")})`}
              className={cn(
                "flex h-8 shrink-0 items-center gap-2 rounded-[2px] border px-2.5 text-[12px] whitespace-nowrap transition-colors duration-120",
                active
                  ? "border-hairline-strong bg-surface-raised text-ink"
                  : "border-transparent text-ink-muted hover:bg-surface-raised hover:text-ink",
              )}
            >
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: riskToneVar(tone) }}
                aria-hidden="true"
              />
              <span className="max-w-44 truncate">{site.name}</span>
              {active ? (
                <span className="sr-only"> (selected)</span>
              ) : null}
            </button>
          );
        })}
      </div>
      {lastLoadedAt ? (
        <span className="hidden shrink-0 font-mono-data text-[10px] text-ink-faint whitespace-nowrap xl:inline">
          Synced {formatUtc(lastLoadedAt)}
        </span>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh sites, scores, and hazards"
            className="shrink-0 text-ink-muted"
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "animate-spin")}
              strokeWidth={1.5}
              aria-hidden="true"
            />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          Refresh sites, scores, and hazards
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

/** Live dispatch view: map on the left, resizable inspector on the right. */
export function DispatchView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const siteParam = searchParams.get("site");
  const { user } = useAuth();
  const canOperate = roleAtLeast(user, "operator");
  const canAdmin = roleAtLeast(user, "admin");
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const now = useNowSeconds();

  const [sites, setSites] = useState<Site[]>([]);
  const [predictions, setPredictions] = useState<RiskPrediction[]>([]);
  const [hazards, setHazards] = useState<HazardEvent[]>([]);
  const [coreStatus, setCoreStatus] = useState<"loading" | "ready" | "error">("loading");
  const [coreError, setCoreError] = useState<string | null>(null);
  const [coreWarnings, setCoreWarnings] = useState<string[]>([]);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const [refreshingCore, setRefreshingCore] = useState(false);
  const hasSites = useRef(false);

  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(null);
  const [weather, setWeather] = useState<WeatherState>(EMPTY_WEATHER);
  const weatherRequest = useRef(0);

  const [scoring, setScoring] = useState(false);
  const [scoreError, setScoreError] = useState<string | null>(null);
  const [ingesting, setIngesting] = useState<"weather" | "hazards" | "all" | null>(null);
  const [seeding, setSeeding] = useState(false);

  const loadCore = useCallback(async (mode: "initial" | "refresh") => {
    if (mode === "initial") {
      setCoreStatus("loading");
      setCoreError(null);
    } else {
      setRefreshingCore(true);
    }
    const [sitesRes, predictionsRes, hazardsRes] = await Promise.allSettled([
      gateway.listSites(),
      gateway.listPredictions({ limit: PREDICTION_LIMIT }),
      gateway.listHazards({ limit: HAZARD_LIMIT }),
    ]);

    if (sitesRes.status === "rejected") {
      const message = errorMessage(sitesRes.reason);
      if (mode === "initial" || !hasSites.current) {
        setCoreStatus("error");
        setCoreError(message);
      } else {
        toast.error(`Could not refresh sites: ${message}`);
      }
    } else {
      hasSites.current = sitesRes.value.length > 0;
      setSites(sitesRes.value);
      setPredictions((prev) => (predictionsRes.status === "fulfilled" ? predictionsRes.value : prev));
      setHazards((prev) => (hazardsRes.status === "fulfilled" ? hazardsRes.value : prev));
      setCoreStatus("ready");
      setCoreError(null);
    }

    const warnings: string[] = [];
    if (predictionsRes.status === "rejected") {
      warnings.push(`Risk predictions unavailable: ${errorMessage(predictionsRes.reason)}`);
    }
    if (hazardsRes.status === "rejected") {
      warnings.push(`Hazard events unavailable: ${errorMessage(hazardsRes.reason)}`);
    }
    setCoreWarnings(warnings);
    setLastLoadedAt(Date.now());
    setRefreshingCore(false);
  }, []);

  useEffect(() => {
    void loadCore("initial");
  }, [loadCore]);

  // Keep selection aligned with the URL param once sites are loaded.
  useEffect(() => {
    if (coreStatus !== "ready") return;
    setSelectedSiteId((current) => {
      if (siteParam && sites.some((site) => site.id === siteParam)) {
        return siteParam === current ? current : siteParam;
      }
      if (current && sites.some((site) => site.id === current)) return current;
      return sites[0]?.id ?? null;
    });
  }, [coreStatus, siteParam, sites]);

  // Mirror the selection into the address bar without triggering navigation.
  useEffect(() => {
    if (!selectedSiteId || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("site") === selectedSiteId) return;
    url.searchParams.set("site", selectedSiteId);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [selectedSiteId]);

  const loadWeather = useCallback(async (siteId: string) => {
    const requestId = ++weatherRequest.current;
    setWeather((prev) => ({
      siteId,
      rows: prev.siteId === siteId ? prev.rows : [],
      loading: true,
      error: null,
    }));
    try {
      const rows = await gateway.listWeather(siteId, WEATHER_LIMIT);
      if (weatherRequest.current !== requestId) return;
      setWeather({ siteId, rows, loading: false, error: null });
    } catch (error) {
      if (weatherRequest.current !== requestId) return;
      setWeather((prev) => ({
        siteId,
        rows: prev.siteId === siteId ? prev.rows : [],
        loading: false,
        error: errorMessage(error),
      }));
    }
  }, []);

  useEffect(() => {
    if (!selectedSiteId) return;
    void loadWeather(selectedSiteId);
  }, [selectedSiteId, loadWeather]);

  const refreshPredictions = useCallback(async () => {
    try {
      const rows = await gateway.listPredictions({ limit: PREDICTION_LIMIT });
      setPredictions(rows);
    } catch (error) {
      toast.error(`Could not refresh risk predictions: ${errorMessage(error)}`);
    }
  }, []);

  const refreshHazards = useCallback(async () => {
    try {
      const rows = await gateway.listHazards({ limit: HAZARD_LIMIT });
      setHazards(rows);
    } catch (error) {
      toast.error(`Could not refresh hazards: ${errorMessage(error)}`);
    }
  }, []);

  const latestBySite = useMemo(() => latestPredictionsBySite(predictions), [predictions]);
  const riskBySite = useMemo(() => riskClassBySite(predictions), [predictions]);
  const selectedSite = useMemo(
    () => sites.find((site) => site.id === selectedSiteId) ?? null,
    [sites, selectedSiteId],
  );
  const selectedPrediction = selectedSiteId ? latestBySite.get(selectedSiteId) ?? null : null;
  const selectedWeather = weather.siteId === selectedSiteId ? weather.rows : [];

  const selectSite = useCallback((siteId: string) => {
    setSelectedSiteId(siteId);
    setScoreError(null);
  }, []);

  // J/K cycles sites when focus is not in a field or dialog.
  useEffect(() => {
    if (sites.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "j" && event.key !== "k") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target) {
        if (target.isContentEditable) return;
        if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
        if (target.closest('[role="dialog"], [role="listbox"], [role="menu"]')) return;
      }
      event.preventDefault();
      setSelectedSiteId((current) => {
        const index = sites.findIndex((site) => site.id === current);
        const delta = event.key === "j" ? 1 : -1;
        const base = index < 0 ? (delta > 0 ? -1 : 0) : index;
        const next = sites[(base + delta + sites.length) % sites.length];
        return next.id;
      });
      setScoreError(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sites]);

  const handleScoreRisk = useCallback(async () => {
    if (!selectedSiteId || scoring || !canOperate) return;
    setScoring(true);
    setScoreError(null);
    try {
      await gateway.predictRisk({ site_id: selectedSiteId });
      const rows = await gateway.listPredictions({ limit: PREDICTION_LIMIT });
      setPredictions(rows);
      toast.success("Risk score updated");
    } catch (error) {
      setScoreError(errorMessage(error));
    } finally {
      setScoring(false);
    }
  }, [canOperate, scoring, selectedSiteId]);

  const handleIngestWeather = useCallback(async () => {
    if (!selectedSiteId || ingesting || !canOperate) return;
    setIngesting("weather");
    try {
      const result = await gateway.ingestWeather({ site_ids: [selectedSiteId] });
      toast.success(
        `Open-Meteo ingest stored ${result.snapshots_upserted} snapshots for ${result.sites_succeeded} site${result.sites_succeeded === 1 ? "" : "s"}`,
      );
      await loadWeather(selectedSiteId);
    } catch (error) {
      toast.error(`Weather ingest failed: ${errorMessage(error)}`);
    } finally {
      setIngesting(null);
    }
  }, [canOperate, ingesting, loadWeather, selectedSiteId]);

  const handleIngestHazards = useCallback(async () => {
    if (ingesting || !canOperate) return;
    setIngesting("hazards");
    try {
      const result = await gateway.ingestHazards({ limit: HAZARD_LIMIT });
      toast.success(
        `NASA EONET ingest upserted ${result.upserted} events (${result.site_impacts} site impacts)`,
      );
      await refreshHazards();
    } catch (error) {
      toast.error(`Hazard ingest failed: ${errorMessage(error)}`);
    } finally {
      setIngesting(null);
    }
  }, [canOperate, ingesting, refreshHazards]);

  const handleSyncAll = useCallback(async () => {
    if (ingesting || !canOperate) return;
    setIngesting("all");
    const [weatherRes, hazardsRes] = await Promise.allSettled([
      selectedSiteId
        ? gateway.ingestWeather({ site_ids: [selectedSiteId] })
        : gateway.ingestWeather({}),
      gateway.ingestHazards({ limit: HAZARD_LIMIT }),
    ]);
    if (weatherRes.status === "fulfilled") {
      toast.success(`Synced ${weatherRes.value.snapshots_upserted} weather snapshots`);
      if (selectedSiteId) await loadWeather(selectedSiteId);
    } else {
      toast.error(`Weather sync failed: ${errorMessage(weatherRes.reason)}`);
    }
    if (hazardsRes.status === "fulfilled") {
      toast.success(`Synced ${hazardsRes.value.upserted} EONET hazards`);
      await refreshHazards();
    } else {
      toast.error(`Hazard sync failed: ${errorMessage(hazardsRes.reason)}`);
    }
    setIngesting(null);
  }, [canOperate, ingesting, loadWeather, refreshHazards, selectedSiteId]);

  const handleSeedSites = useCallback(async () => {
    if (seeding) return;
    setSeeding(true);
    try {
      const result = await gateway.seedSites();
      toast.success(`Seeded ${result.upserted} sites (${result.total_sites} total)`);
      await loadCore("refresh");
    } catch (error) {
      toast.error(`Seeding sites failed: ${errorMessage(error)}`);
    } finally {
      setSeeding(false);
    }
  }, [loadCore, seeding]);

  const handleRunSettled = useCallback(
    (runId: string, status: AgentRunStatus) => {
      void refreshPredictions();
      window.dispatchEvent(new Event(RUNS_CHANGED_EVENT));
      if (status === "awaiting_approval") {
        toast("Run waiting for approval", {
          description: "No webhook leaves the gateway until an operator decides in the queue.",
          action: {
            label: "Open queue",
            onClick: () => router.push(`/queue?run=${encodeURIComponent(runId)}`),
          },
        });
      }
    },
    [refreshPredictions, router],
  );

  const refreshWeather = useCallback(() => {
    if (selectedSiteId) void loadWeather(selectedSiteId);
  }, [loadWeather, selectedSiteId]);

  const siteStrip =
    sites.length > 0 ? (
      <SiteStrip
        sites={sites}
        riskBySite={riskBySite}
        selectedSiteId={selectedSiteId}
        onSelect={selectSite}
        onRefresh={() => void loadCore("refresh")}
        refreshing={refreshingCore}
        lastLoadedAt={lastLoadedAt}
      />
    ) : null;

  let mapPanel: React.ReactNode;
  if (coreStatus === "loading") {
    mapPanel = <MapLoadingPanel />;
  } else if (coreStatus === "error") {
    mapPanel = (
      <div className="hairline-grid flex h-full items-center justify-center p-5">
        <div
          role="alert"
          className="w-full max-w-sm rounded-[4px] border border-critical/40 bg-surface p-4"
        >
          <p className="label-caps text-critical-ink">Console data unavailable</p>
          <h2 className="mt-1.5 text-[16px] font-semibold text-ink">
            Could not load sites from the gateway
          </h2>
          <p className="mt-1.5 text-[12px] leading-relaxed text-ink-muted">{coreError}</p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => void loadCore("initial")}
          >
            <RotateCw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            Retry
          </Button>
        </div>
      </div>
    );
  } else if (sites.length === 0) {
    mapPanel = (
      <div className="hairline-grid flex h-full items-center justify-center p-5">
        <div className="w-full max-w-md rounded-[4px] border border-hairline bg-surface p-5">
          <p className="label-caps">Dispatch empty</p>
          <h2 className="mt-1.5 text-[17px] font-semibold tracking-[-0.01em] text-ink">
            No monitored sites yet
          </h2>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
            Add a site with its coordinates and thresholds, then ingest weather and hazards.
            Admins can also load the six demo sites from the seed file.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button asChild size="sm">
              <Link href="/onboarding">
                <MapPin className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Add a site
              </Link>
            </Button>
            {canAdmin ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleSeedSites()}
                disabled={seeding}
              >
                {seeding ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
                ) : null}
                {seeding ? "Seeding…" : "Seed demo sites"}
              </Button>
            ) : null}
          </div>
          {!canAdmin ? (
            <p className="mt-3 text-[11px] text-ink-muted">
              An admin can seed the demo sites; operators can add sites one at a time.
            </p>
          ) : null}
        </div>
      </div>
    );
  } else {
    mapPanel = (
      <DispatchMap
        sites={sites}
        riskBySite={riskBySite}
        hazards={hazards}
        selectedSiteId={selectedSiteId}
        onSelectSite={selectSite}
      />
    );
  }

  let inspector: React.ReactNode;
  if (selectedSite) {
    inspector = (
      <SiteInspector
        site={selectedSite}
        prediction={selectedPrediction}
        predictionLoading={false}
        weather={selectedWeather}
        weatherLoading={weather.loading && weather.siteId === selectedSiteId}
        weatherError={weather.siteId === selectedSiteId ? weather.error : null}
        hazards={hazards}
        hazardsError={null}
        now={now}
        canOperate={canOperate}
        scoring={scoring}
        scoreError={scoreError}
        ingesting={ingesting}
        onScoreRisk={() => void handleScoreRisk()}
        onRefreshWeather={refreshWeather}
        onIngestWeather={() => void handleIngestWeather()}
        onRefreshHazards={() => void refreshHazards()}
        onIngestHazards={() => void handleIngestHazards()}
        onSyncAll={() => void handleSyncAll()}
        onRunSettled={handleRunSettled}
      />
    );
  } else if (coreStatus === "ready") {
    inspector = (
      <div className="px-5 py-8 text-center text-[13px] text-ink-muted">
        Select a site on the map or in the site strip to inspect its weather, risk score, and
        triage run.
      </div>
    );
  } else {
    inspector = (
      <div className="space-y-4 px-5 py-5" aria-busy="true" aria-label="Loading site details">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="mt-6 h-24 w-full" />
        <Skeleton className="h-36 w-full" />
      </div>
    );
  }

  const warningsBanner =
    coreWarnings.length > 0 ? (
      <div
        role="status"
        className="shrink-0 border-b border-warning/35 bg-warning/[0.07] px-3 py-1.5 text-[11px] leading-snug text-warning"
      >
        {coreWarnings.join(" · ")}
      </div>
    ) : null;

  if (!isDesktop) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-canvas">
        {siteStrip}
        {warningsBanner}
        <div className="h-[42dvh] max-h-[430px] min-h-[250px] shrink-0 border-b border-hairline">
          {mapPanel}
        </div>
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto bg-surface">
          {inspector}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {warningsBanner}
      <Group orientation="horizontal" className="min-h-0 flex-1">
        <Panel id="dispatch-map-panel" defaultSize="58%" minSize="30%" className="min-h-0">
          <div className="flex h-full min-h-0 flex-col">
            {siteStrip}
            <div className="min-h-0 flex-1">{mapPanel}</div>
          </div>
        </Panel>
        <Separator
          aria-label="Resize inspector"
          className="group relative flex w-1.5 shrink-0 justify-center bg-surface focus-visible:outline-none"
        >
          <span
            aria-hidden="true"
            className="block w-px bg-hairline transition-colors duration-120 group-hover:bg-warning/70 group-focus-visible:bg-warning group-data-[separator=active]:bg-warning"
          />
        </Separator>
        <Panel
          id="dispatch-inspector-panel"
          defaultSize={480}
          minSize={360}
          maxSize="64%"
          className="min-h-0 border-l border-hairline"
        >
          <div className="scrollbar-thin h-full min-h-0 overflow-y-auto bg-surface">
            {inspector}
          </div>
        </Panel>
      </Group>
    </div>
  );
}
