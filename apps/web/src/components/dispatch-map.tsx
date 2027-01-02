"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  Map as MapLibreMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
  type GeoJSONSource,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { formatCoordPair } from "@/lib/format";
import { hazardsToGeoJson, sitesBounds, sitesToGeoJson } from "@/lib/hazard";
import {
  getGraticuleGeoJson,
  getWorldCountriesGeoJson,
  getWorldLandGeoJson,
} from "@/lib/world-basemap";
import type { HazardEvent, RiskClass, Site } from "@/lib/types";
import { cn } from "@/lib/utils";

const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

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
  "#8f9293",
];

const HAZARD_TONE_COLOR = [
  "match",
  ["get", "tone"],
  "severe",
  "#d15959",
  "watch",
  "#e59a3c",
  "#8f9293",
];

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Local vector style built from bundled Natural Earth 110m boundaries. */
function buildLocalAtlasStyle(): StyleSpecification {
  return {
    version: 8,
    name: "VayuOps Oceanic Atlas",
    sources: {
      graticule: {
        type: "geojson",
        data: getGraticuleGeoJson() as never,
      },
      land: {
        type: "geojson",
        data: getWorldLandGeoJson() as never,
      },
      countries: {
        type: "geojson",
        data: getWorldCountriesGeoJson() as never,
      },
    },
    layers: [
      {
        id: "ocean-bg",
        type: "background",
        paint: {
          "background-color": "#121516",
        },
      },
      {
        id: "graticule-lines",
        type: "line",
        source: "graticule",
        paint: {
          "line-color": "rgba(255,255,255,0.05)",
          "line-width": [
            "case",
            ["any", ["==", ["get", "prime"], true], ["==", ["get", "equator"], true]],
            1,
            0.5,
          ],
          "line-dasharray": [2, 3],
        },
      },
      {
        id: "land-fill",
        type: "fill",
        source: "land",
        paint: {
          "fill-color": "#1d2122",
        },
      },
      {
        id: "country-borders",
        type: "line",
        source: "countries",
        paint: {
          "line-color": "rgba(255,255,255,0.08)",
          "line-width": 0.65,
        },
      },
      {
        id: "coastline",
        type: "line",
        source: "land",
        paint: {
          "line-color": "rgba(78,168,160,0.22)",
          "line-width": 0.8,
        },
      },
    ],
  };
}

/** Generate a circle polygon (approximate km radius) for calm concentric range rings. */
function ringPolygon(lat: number, lon: number, radiusKm: number, steps = 48) {
  const coords: Array<[number, number]> = [];
  const dLat = radiusKm / 111.32;
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const dLon = dLat / cosLat;
  for (let i = 0; i <= steps; i += 1) {
    const theta = (i / steps) * Math.PI * 2;
    coords.push([lon + dLon * Math.cos(theta), lat + dLat * Math.sin(theta)]);
  }
  return coords;
}

/** Concentric range rings + subtle crosshair lines centered on the selected site. */
function selectedSiteReticleGeoJson(
  site: Pick<Site, "lat" | "lon"> | null,
  tone: string,
) {
  if (!site) return EMPTY_COLLECTION;
  const dLat = 2.6;
  const cosLat = Math.max(0.2, Math.cos((site.lat * Math.PI) / 180));
  const dLon = dLat / cosLat;
  return {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { kind: "ring-outer", risk_tone: tone },
        geometry: {
          type: "LineString" as const,
          coordinates: ringPolygon(site.lat, site.lon, 500),
        },
      },
      {
        type: "Feature" as const,
        properties: { kind: "ring-inner", risk_tone: tone },
        geometry: {
          type: "LineString" as const,
          coordinates: ringPolygon(site.lat, site.lon, 200),
        },
      },
      {
        type: "Feature" as const,
        properties: { kind: "crosshair", risk_tone: tone },
        geometry: {
          type: "LineString" as const,
          coordinates: [
            [site.lon - dLon, site.lat],
            [site.lon + dLon, site.lat],
          ],
        },
      },
      {
        type: "Feature" as const,
        properties: { kind: "crosshair", risk_tone: tone },
        geometry: {
          type: "LineString" as const,
          coordinates: [
            [site.lon, site.lat - dLat],
            [site.lon, site.lat + dLat],
          ],
        },
      },
    ],
  };
}

/** Tint the stock dark basemap toward the Oceanic Barometer palette. */
function tintOpenFreeMap(map: MapLibreMap): void {
  const paint = (layerId: string, property: string, value: string) => {
    try {
      if (map.getLayer(layerId)) map.setPaintProperty(layerId, property as never, value as never);
    } catch {
      // Layer paint differs between style revisions.
    }
  };
  paint("background", "background-color", "#121516");
  paint("water", "fill-color", "#151a1c");
  paint("landcover_wood", "fill-color", "#1c2021");
  paint("landuse_residential", "fill-color", "#1a1d1e");
  paint("building", "fill-color", "#171a1b");
}

function attachOperationalLayers(map: MapLibreMap, onSiteClick: (id: string) => void, onSiteHover: (id: string | null) => void) {
  if (!map.getSource("reticle")) {
    map.addSource("reticle", { type: "geojson", data: EMPTY_COLLECTION });
  }
  if (!map.getSource("hazards")) {
    map.addSource("hazards", { type: "geojson", data: EMPTY_COLLECTION });
  }
  if (!map.getSource("sites")) {
    map.addSource("sites", { type: "geojson", data: EMPTY_COLLECTION });
  }

  const addIfMissing = (layer: Parameters<MapLibreMap["addLayer"]>[0]) => {
    if (!map.getLayer(layer.id)) map.addLayer(layer);
  };

  addIfMissing({
    id: "reticle-outer",
    type: "line",
    source: "reticle",
    filter: ["==", ["get", "kind"], "ring-outer"],
    paint: {
      "line-color": RISK_TONE_COLOR as never,
      "line-width": 0.9,
      "line-opacity": 0.32,
      "line-dasharray": [4, 4],
    },
  });
  addIfMissing({
    id: "reticle-inner",
    type: "line",
    source: "reticle",
    filter: ["==", ["get", "kind"], "ring-inner"],
    paint: {
      "line-color": RISK_TONE_COLOR as never,
      "line-width": 1,
      "line-opacity": 0.5,
    },
  });
  addIfMissing({
    id: "reticle-crosshair",
    type: "line",
    source: "reticle",
    filter: ["==", ["get", "kind"], "crosshair"],
    paint: {
      "line-color": "rgba(242,241,237,0.22)",
      "line-width": 0.75,
    },
  });
  addIfMissing({
    id: "hazards-fill",
    type: "fill",
    source: "hazards",
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: {
      "fill-color": HAZARD_TONE_COLOR as never,
      "fill-opacity": 0.14,
    },
  });
  addIfMissing({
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
  addIfMissing({
    id: "hazards-point",
    type: "circle",
    source: "hazards",
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": 4.5,
      "circle-color": HAZARD_TONE_COLOR as never,
      "circle-opacity": 0.85,
      "circle-stroke-color": "#121516",
      "circle-stroke-width": 1.5,
    },
  });
  addIfMissing({
    id: "sites-circle",
    type: "circle",
    source: "sites",
    paint: {
      "circle-radius": 6,
      "circle-color": RISK_TONE_COLOR as never,
      "circle-stroke-color": "#121516",
      "circle-stroke-width": 2,
    },
  });
  addIfMissing({
    id: "sites-selected",
    type: "circle",
    source: "sites",
    filter: ["==", ["get", "selected"], true],
    paint: {
      "circle-radius": 11,
      "circle-color": "rgba(0,0,0,0)",
      "circle-stroke-color": "#f2f1ed",
      "circle-stroke-width": 1.25,
    },
  });

  map.on("click", "sites-circle", (event) => {
    const id = event.features?.[0]?.properties?.id;
    if (typeof id === "string") onSiteClick(id);
  });
  map.on("mouseenter", "sites-circle", () => {
    map.getCanvas().style.cursor = "pointer";
  });
  map.on("mouseleave", "sites-circle", () => {
    map.getCanvas().style.cursor = "";
    onSiteHover(null);
  });
  map.on("mousemove", "sites-circle", (event) => {
    const id = event.features?.[0]?.properties?.id;
    onSiteHover(typeof id === "string" ? id : null);
  });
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
 * MapLibre dispatch map defaulting to a bundled Natural Earth 110m vector
 * atlas so the canvas renders instantly with zero external CDN failures.
 * Operators can optionally switch to OpenFreeMap dark tiles; failures fall
 * back silently to the local atlas.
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
  const [basemap, setBasemap] = useState<"atlas" | "tiles">("atlas");
  const [tileNotice, setTileNotice] = useState<string | null>(null);
  const [hoveredSiteId, setHoveredSiteId] = useState<string | null>(null);
  const [cursor, setCursor] = useState<{ lat: number; lon: number } | null>(null);

  const latest = useRef({ sites, riskBySite, hazards, selectedSiteId, onSelectSite });
  const fromMapClick = useRef<string | null>(null);
  const skipFocusFor = useRef<string | null>(null);
  const fitted = useRef(false);

  useEffect(() => {
    latest.current = { sites, riskBySite, hazards, selectedSiteId, onSelectSite };
  });

  const syncData = useCallback((map: MapLibreMap) => {
    const cur = latest.current;
    const siteSource = map.getSource("sites") as GeoJSONSource | undefined;
    const hazardSource = map.getSource("hazards") as GeoJSONSource | undefined;
    const reticleSource = map.getSource("reticle") as GeoJSONSource | undefined;
    if (siteSource) {
      siteSource.setData(sitesToGeoJson(cur.sites, cur.riskBySite, cur.selectedSiteId) as never);
    }
    if (hazardSource) {
      hazardSource.setData(hazardsToGeoJson(cur.hazards) as never);
    }
    if (reticleSource) {
      const selected = cur.sites.find((s) => s.id === cur.selectedSiteId) ?? null;
      const riskClass = selected ? cur.riskBySite.get(selected.id) ?? null : null;
      const tone =
        riskClass === 2 ? "severe" : riskClass === 1 ? "watch" : riskClass === 0 ? "nominal" : "unknown";
      reticleSource.setData(selectedSiteReticleGeoJson(selected, tone) as never);
    }
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let map: MapLibreMap;
    try {
      setWorkerUrl("/maplibre-gl-worker.js");
      map = new MapLibreMap({
        container,
        style: buildLocalAtlasStyle(),
        center: [52, 24],
        zoom: 2.1,
        minZoom: 1,
        attributionControl: { compact: true },
        // MapLibre defaults to "high-performance", which returns a null WebGL2
        // context on machines with a blocklisted GPU or software rendering.
        canvasContextAttributes: { powerPreference: "default" },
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

    const onSiteClick = (id: string) => {
      fromMapClick.current = id;
      latest.current.onSelectSite(id);
    };

    map.on("style.load", () => {
      if (cancelled) return;
      if (map.getSource("openmaptiles")) tintOpenFreeMap(map);
      attachOperationalLayers(map, onSiteClick, setHoveredSiteId);
      syncData(map);
      setLoaded(true);
    });

    map.on("mousemove", (event) => {
      const lat = Math.round(event.lngLat.lat * 100) / 100;
      const lon = Math.round(event.lngLat.lng * 100) / 100;
      setCursor((current) =>
        current && current.lat === lat && current.lon === lon ? current : { lat, lon },
      );
    });
    map.on("mouseout", () => setCursor(null));

    map.on("error", () => {
      if (cancelled) return;
      if (basemap === "tiles") {
        setTileNotice("External tiles blocked or unreachable; fell back to local atlas.");
        setBasemap("atlas");
      }
    });

    return () => {
      cancelled = true;
      mapRef.current = null;
      setLoaded(false);
      map.remove();
    };
    // Mount map once; basemap switches call setStyle below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncData]);

  // Switch between bundled vector atlas and OpenFreeMap dark tiles without remounting WebGL.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    if (basemap === "tiles") {
      map.setStyle(OPENFREEMAP_STYLE_URL);
      const timer = window.setTimeout(() => {
        if (!map.isStyleLoaded()) {
          setTileNotice("External tiles timed out; restored local vector atlas.");
          setBasemap("atlas");
        }
      }, 6500);
      const onError = () => {
        setTileNotice("External tiles failed to load; restored local vector atlas.");
        setBasemap("atlas");
      };
      map.once("error", onError);
      return () => {
        window.clearTimeout(timer);
        map.off("error", onError);
      };
    }
    if (map.getSource("openmaptiles")) {
      map.setStyle(buildLocalAtlasStyle());
    }
  }, [basemap, loaded]);

  // Push fresh GeoJSON whenever sites, scores, hazards, or selection change.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    syncData(map);
  }, [loaded, sites, riskBySite, hazards, selectedSiteId, syncData]);

  // Frame all sites once when data first arrives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded || fitted.current || sites.length === 0) return;
    fitted.current = true;
    const bounds = sitesBounds(sites);
    if (!bounds) return;
    skipFocusFor.current = latest.current.selectedSiteId;
    const container = map.getContainer();
    const duration = prefersReducedMotion() ? 0 : 700;
    if (sites.length === 1) {
      map.jumpTo({ center: [sites[0].lon, sites[0].lat], zoom: 4.5 });
    } else if (container.clientWidth >= 200 && container.clientHeight >= 160) {
      const pad = Math.min(44, Math.floor(Math.min(container.clientWidth, container.clientHeight) * 0.12));
      try {
        map.fitBounds(bounds, {
          padding: { top: pad, bottom: pad, left: pad, right: pad },
          maxZoom: 4.6,
          duration,
        });
      } catch {
        map.jumpTo({ center: [20, 22], zoom: 1.5 });
      }
    } else {
      map.jumpTo({ center: [20, 22], zoom: 1.4 });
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
      zoom: Math.max(map.getZoom(), 3.9),
      duration: prefersReducedMotion() ? 0 : 550,
      essential: true,
    });
  }, [loaded, selectedSiteId]);

  const hovered = hoveredSiteId
    ? sites.find((site) => site.id === hoveredSiteId) ?? null
    : null;

  return (
    <div className={cn("relative h-full min-h-0 w-full overflow-hidden bg-canvas", className)}>
      {/* MapLibre adds .maplibregl-map (position: relative) to the container, so
          size it with an explicit wrapper instead of relying on .absolute winning
          the cascade against the library stylesheet. */}
      <div className="absolute inset-0">
        <div
          ref={containerRef}
          className="h-full w-full"
          role="application"
          aria-label="Dispatch map of monitored sites and nearby hazard events. Use the site strip for keyboard selection."
        />
      </div>

      {mapError ? (
        <div
          role="alert"
          className="absolute inset-0 flex items-center justify-center bg-canvas p-6"
        >
          <div className="max-w-sm rounded-[4px] border border-critical/40 bg-surface p-4">
            <p className="text-[12px] font-medium text-critical-ink">Map unavailable</p>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">{mapError}</p>
          </div>
        </div>
      ) : null}

      {loaded && !mapError ? (
        <div className="absolute top-3 left-3 z-10 flex flex-col gap-2">
          <div className="flex items-center gap-1 rounded-[2px] border border-hairline bg-surface/90 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setBasemap("atlas")}
              aria-pressed={basemap === "atlas"}
              className={cn(
                "rounded-[1px] px-2 py-1 transition-colors duration-120",
                basemap === "atlas"
                  ? "bg-surface-raised text-ink"
                  : "text-ink-muted hover:text-ink",
              )}
            >
              Atlas
            </button>
            <button
              type="button"
              onClick={() => {
                setTileNotice(null);
                setBasemap("tiles");
              }}
              aria-pressed={basemap === "tiles"}
              className={cn(
                "rounded-[1px] px-2 py-1 transition-colors duration-120",
                basemap === "tiles"
                  ? "bg-surface-raised text-ink"
                  : "text-ink-muted hover:text-ink",
              )}
            >
              Tiles
            </button>
          </div>

          <ul
            className="pointer-events-none flex flex-col gap-1 rounded-[2px] border border-hairline bg-surface/85 px-2.5 py-2 text-[11px] text-ink-muted"
            aria-hidden="true"
          >
            <li className="flex items-center gap-2">
              <span className="size-1.5 rounded-full bg-nominal" />
              Nominal
            </li>
            <li className="flex items-center gap-2">
              <span className="size-1.5 rounded-full bg-warning" />
              Watch
            </li>
            <li className="flex items-center gap-2">
              <span className="size-1.5 rounded-full bg-critical" />
              Severe / hazard
            </li>
          </ul>
        </div>
      ) : null}

      {tileNotice && !mapError ? (
        <p
          role="status"
          className="pointer-events-none absolute top-3 left-32 z-10 max-w-60 rounded-[2px] border border-warning/35 bg-surface/92 px-2.5 py-1.5 text-[11px] leading-snug text-warning"
        >
          {tileNotice}
        </p>
      ) : null}

      {loaded && !mapError ? (
        <div className="pointer-events-none absolute right-3 bottom-9 z-10 flex flex-col items-end gap-1">
          {hovered ? (
            <span className="rounded-[2px] border border-hairline bg-surface/90 px-2 py-1 text-[11px] text-ink">
              {hovered.name}
              <span className="ml-1.5 text-ink-muted">{hovered.site_type.replace(/_/g, " ")}</span>
            </span>
          ) : null}
          <span className="rounded-[2px] border border-hairline bg-surface/90 px-2 py-0.5 font-mono-data text-[11px] text-ink-muted tabular-nums">
            {cursor ? formatCoordPair(cursor.lat, cursor.lon, 2) : "Hover map for coordinates"}
          </span>
        </div>
      ) : null}
    </div>
  );
}

const DispatchMap = memo(DispatchMapComponent);
export default DispatchMap;
