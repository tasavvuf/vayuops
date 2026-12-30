"use client";

import { memo, useEffect, useRef, useState } from "react";
import {
  Map as MapLibreMap,
  NavigationControl,
  ScaleControl,
  type GeoJSONSource,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { formatCoordPair } from "@/lib/format";
import { hazardsToGeoJson, sitesBounds, sitesToGeoJson } from "@/lib/hazard";
import type { HazardEvent, RiskClass, Site } from "@/lib/types";
import { cn } from "@/lib/utils";

const STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

const EMPTY_COLLECTION = { type: "FeatureCollection" as const, features: [] };

const RISK_TONE_COLOR = [
  "match",
  ["get", "risk_tone"],
  "nominal",
  "#4ea8a0",
  "watch",
  "#e59a3c",
  "severe",
  "#d15959",
  "#8c8c8c",
];

const HAZARD_TONE_COLOR = [
  "match",
  ["get", "tone"],
  "severe",
  "#d15959",
  "watch",
  "#e59a3c",
  "#8c8c8c",
];

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Tint the stock dark basemap toward the console palette. Missing layers are skipped. */
function tintBasemap(map: MapLibreMap): void {
  const paint = (layerId: string, property: string, value: string) => {
    try {
      if (map.getLayer(layerId)) map.setPaintProperty(layerId, property as never, value as never);
    } catch {
      // Layer paint differs between style revisions; the default color is fine.
    }
  };
  paint("background", "background-color", "#181818");
  paint("water", "fill-color", "#202224");
  paint("landcover_wood", "fill-color", "#202020");
  paint("landuse_residential", "fill-color", "#1b1b1b");
  paint("building", "fill-color", "#161616");
}

export interface DispatchMapProps {
  sites: readonly Site[];
  riskBySite: ReadonlyMap<string, RiskClass | null>;
  hazards: readonly HazardEvent[];
  selectedSiteId: string | null;
  onSelectSite: (siteId: string) => void;
  className?: string;
}

/**
 * MapLibre dispatch map with site markers colored by risk class and EONET
 * hazards drawn underneath. Client-only: load this with `next/dynamic` and
 * `ssr: false`.
 */
function DispatchMapComponent({
  sites,
  riskBySite,
  hazards,
  selectedSiteId,
  onSelectSite,
  className,
}: DispatchMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const [tileIssue, setTileIssue] = useState(false);
  const [hoveredSiteId, setHoveredSiteId] = useState<string | null>(null);
  const [cursor, setCursor] = useState<{ lat: number; lon: number } | null>(null);

  // Latest props for callbacks registered once on the map.
  const latest = useRef({ sites, riskBySite, hazards, selectedSiteId, onSelectSite });
  const fromMapClick = useRef<string | null>(null);
  const skipFocusFor = useRef<string | null>(null);
  const fitted = useRef(false);

  useEffect(() => {
    latest.current = { sites, riskBySite, hazards, selectedSiteId, onSelectSite };
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: STYLE_URL,
        center: [55, 22],
        zoom: 2.1,
        minZoom: 1,
        attributionControl: { compact: true },
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? `Map canvas could not start: ${error.message}`
          : "Map canvas could not start in this browser.";
      queueMicrotask(() => {
        if (!cancelled) setMapError(message);
      });
      return () => {
        cancelled = true;
      };
    }
    mapRef.current = map;

    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    map.addControl(new ScaleControl({ unit: "metric", maxWidth: 96 }), "bottom-left");

    map.on("load", () => {
      if (cancelled) return;
      tintBasemap(map);

      map.addSource("hazards", { type: "geojson", data: EMPTY_COLLECTION });
      map.addSource("sites", { type: "geojson", data: EMPTY_COLLECTION });

      map.addLayer({
        id: "hazards-fill",
        type: "fill",
        source: "hazards",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "fill-color": HAZARD_TONE_COLOR as never,
          "fill-opacity": 0.14,
        },
      });
      map.addLayer({
        id: "hazards-line",
        type: "line",
        source: "hazards",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "line-color": HAZARD_TONE_COLOR as never,
          "line-width": 1.2,
          "line-opacity": 0.8,
        },
      });
      map.addLayer({
        id: "hazards-point",
        type: "circle",
        source: "hazards",
        filter: ["==", ["geometry-type"], "Point"],
        paint: {
          "circle-radius": 5,
          "circle-color": HAZARD_TONE_COLOR as never,
          "circle-opacity": 0.85,
          "circle-stroke-color": "#1c1c1c",
          "circle-stroke-width": 1.5,
        },
      });
      map.addLayer({
        id: "sites-circle",
        type: "circle",
        source: "sites",
        paint: {
          "circle-radius": 6,
          "circle-color": RISK_TONE_COLOR as never,
          "circle-stroke-color": "#1c1c1c",
          "circle-stroke-width": 2,
        },
      });
      map.addLayer({
        id: "sites-selected",
        type: "circle",
        source: "sites",
        filter: ["==", ["get", "selected"], true],
        paint: {
          "circle-radius": 12,
          "circle-color": "rgba(0,0,0,0)",
          "circle-stroke-color": "#ededed",
          "circle-stroke-width": 1.5,
        },
      });

      map.on("click", "sites-circle", (event) => {
        const feature = event.features?.[0];
        const id = feature?.properties?.id;
        if (typeof id !== "string") return;
        fromMapClick.current = id;
        latest.current.onSelectSite(id);
      });
      map.on("mouseenter", "sites-circle", () => {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", "sites-circle", () => {
        map.getCanvas().style.cursor = "";
        setHoveredSiteId(null);
      });
      map.on("mousemove", "sites-circle", (event) => {
        const feature = event.features?.[0];
        const id = feature?.properties?.id;
        setHoveredSiteId(typeof id === "string" ? id : null);
      });
      map.on("mousemove", (event) => {
        const lat = Math.round(event.lngLat.lat * 100) / 100;
        const lon = Math.round(event.lngLat.lng * 100) / 100;
        setCursor((current) =>
          current && current.lat === lat && current.lon === lon ? current : { lat, lon },
        );
      });
      map.on("mouseout", () => setCursor(null));
      setLoaded(true);
    });

    map.on("error", (event) => {
      if (cancelled) return;
      if (event.error) setTileIssue(true);
    });

    return () => {
      cancelled = true;
      mapRef.current = null;
      setLoaded(false);
      map.remove();
    };
  }, []);

  // Push fresh GeoJSON whenever sites, scores, hazards, or selection change.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    const siteSource = map.getSource("sites") as GeoJSONSource | undefined;
    const hazardSource = map.getSource("hazards") as GeoJSONSource | undefined;
    if (!siteSource || !hazardSource) return;
    siteSource.setData(sitesToGeoJson(sites, riskBySite, selectedSiteId) as never);
    hazardSource.setData(hazardsToGeoJson(hazards) as never);
  }, [loaded, sites, riskBySite, hazards, selectedSiteId]);

  // Frame all sites once when data first arrives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded || fitted.current || sites.length === 0) return;
    fitted.current = true;
    const bounds = sitesBounds(sites);
    if (!bounds) return;
    skipFocusFor.current = latest.current.selectedSiteId;
    const duration = prefersReducedMotion() ? 0 : 800;
    if (sites.length === 1) {
      map.jumpTo({ center: [sites[0].lon, sites[0].lat], zoom: 4.6 });
    } else {
      map.fitBounds(bounds, {
        padding: { top: 56, bottom: 48, left: 48, right: 48 },
        maxZoom: 5,
        duration,
      });
    }
  }, [loaded, sites]);

  // Ease to sites selected from the list or keyboard, not from map clicks.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded || !selectedSiteId) return;
    if (fromMapClick.current === selectedSiteId) {
      fromMapClick.current = null;
      return;
    }
    if (skipFocusFor.current === selectedSiteId) {
      skipFocusFor.current = null;
      return;
    }
    const site = latest.current.sites.find((item) => item.id === selectedSiteId);
    if (!site) return;
    map.easeTo({
      center: [site.lon, site.lat],
      zoom: Math.max(map.getZoom(), 4.2),
      duration: prefersReducedMotion() ? 0 : 650,
      essential: true,
    });
  }, [loaded, selectedSiteId]);

  const hovered = hoveredSiteId
    ? sites.find((site) => site.id === hoveredSiteId) ?? null
    : null;

  return (
    <div className={cn("relative h-full min-h-0 w-full overflow-hidden bg-canvas", className)}>
      <div
        ref={containerRef}
        className="absolute inset-0"
        role="application"
        aria-label="Dispatch map of monitored sites and nearby hazard events. Use the site list for keyboard selection."
      />

      {mapError ? (
        <div
          role="alert"
          className="absolute inset-0 flex items-center justify-center bg-canvas p-6"
        >
          <div className="max-w-sm rounded-[4px] border border-critical/40 bg-surface p-4">
            <p className="label-caps text-critical-ink">Map unavailable</p>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">{mapError}</p>
            <p className="mt-2 text-[12px] leading-relaxed text-ink-muted">
              Site selection, weather, risk scores, and triage still work from the list beside
              the map.
            </p>
          </div>
        </div>
      ) : null}

      {!loaded && !mapError ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <span className="rounded-[2px] border border-hairline bg-surface/90 px-3 py-1.5 font-mono-data text-[11px] tracking-[0.06em] text-ink-muted uppercase">
            Loading basemap…
          </span>
        </div>
      ) : null}

      {loaded && !mapError ? (
        <div
          className="pointer-events-none absolute top-2 left-2 z-10 rounded-[2px] border border-hairline bg-surface/92 px-2.5 py-2"
          aria-hidden="true"
        >
          <p className="label-caps mb-1.5">Layers</p>
          <ul className="flex flex-col gap-1 text-[11px] text-ink-muted">
            <li className="flex items-center gap-2">
              <span className="size-2 rounded-full bg-nominal" />
              Nominal site
            </li>
            <li className="flex items-center gap-2">
              <span className="size-2 rounded-full bg-warning" />
              Watch
            </li>
            <li className="flex items-center gap-2">
              <span className="size-2 rounded-full bg-critical" />
              Severe / EONET hazard
            </li>
          </ul>
        </div>
      ) : null}

      {tileIssue && !mapError ? (
        <p
          role="status"
          className="pointer-events-none absolute top-24 left-2 z-10 max-w-52 rounded-[2px] border border-warning/40 bg-surface/92 px-2.5 py-1.5 text-[11px] leading-snug text-warning"
        >
          Some basemap tiles or the style failed to load. Sites and scores below are still
          live.
        </p>
      ) : null}

      {loaded && !mapError ? (
        <div className="pointer-events-none absolute right-2 bottom-9 z-10 flex flex-col items-end gap-1">
          {hovered ? (
            <span className="rounded-[2px] border border-hairline bg-surface/92 px-2 py-1 text-[11px] text-ink">
              {hovered.name}
              <span className="ml-1.5 text-ink-muted">{hovered.site_type.replace(/_/g, " ")}</span>
            </span>
          ) : null}
          <span className="rounded-[2px] border border-hairline bg-surface/92 px-2 py-0.5 font-mono-data text-[11px] text-ink-muted tabular-nums">
            {cursor ? formatCoordPair(cursor.lat, cursor.lon, 2) : "Move over map for coords"}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** Memoized so the one-second inspector clock does not re-render the map. */
const DispatchMap = memo(DispatchMapComponent);
export default DispatchMap;
