"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
  type GeoJSONSource,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { formatCoordPair } from "@/lib/format";
import { hazardsToGeoJson, sitesBounds, sitesToGeoJson } from "@/lib/hazard";
import { buildDetailedMapStyle } from "@/lib/map-style";
import {
  getGraticuleGeoJson,
  getWorldCountriesGeoJson,
  getWorldLandGeoJson,
} from "@/lib/world-basemap";
import type { HazardEvent, RiskClass, Site } from "@/lib/types";
import { cn } from "@/lib/utils";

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
          "background-color": "#0f1618",
        },
      },
      {
        id: "graticule-lines",
        type: "line",
        source: "graticule",
        paint: {
          "line-color": "rgba(242,241,237,0.045)",
          "line-width": [
            "case",
            ["any", ["==", ["get", "prime"], true], ["==", ["get", "equator"], true]],
            0.9,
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
          "fill-color": "#1b2021",
        },
      },
      {
        id: "country-borders",
        type: "line",
        source: "countries",
        paint: {
          "line-color": "rgba(242,241,237,0.11)",
          "line-width": 0.55,
        },
      },
      {
        id: "coastline",
        type: "line",
        source: "land",
        paint: {
          "line-color": "rgba(78,168,160,0.30)",
          "line-width": 0.75,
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
 * MapLibre dispatch map that renders the bundled Natural Earth 50m atlas
 * instantly, then upgrades to the detailed OpenFreeMap vector style when the
 * network allows. Operators can switch between the two; failures fall back
 * to the local atlas with a status notice.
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
  const [basemap, setBasemap] = useState<"atlas" | "detailed">("atlas");
  const [tileNotice, setTileNotice] = useState<string | null>(null);
  const [hoveredSiteId, setHoveredSiteId] = useState<string | null>(null);
  const [cursor, setCursor] = useState<{ lat: number; lon: number } | null>(null);

  const latest = useRef({ sites, riskBySite, hazards, selectedSiteId, onSelectSite });
  const fromMapClick = useRef<string | null>(null);
  const skipFocusFor = useRef<string | null>(null);
  const fitted = useRef(false);
  const autoUpgradeTried = useRef(false);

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
      attachOperationalLayers(map, onSiteClick, setHoveredSiteId);
      syncData(map);
      setLoaded(true);
      if (!autoUpgradeTried.current) {
        autoUpgradeTried.current = true;
        if (typeof navigator === "undefined" || navigator.onLine !== false) {
          setBasemap("detailed");
        }
      }
    });

    map.on("mousemove", (event) => {
      const lat = Math.round(event.lngLat.lat * 100) / 100;
      const lon = Math.round(event.lngLat.lng * 100) / 100;
      setCursor((current) =>
        current && current.lat === lat && current.lon === lon ? current : { lat, lon },
      );
    });
    map.on("mouseout", () => setCursor(null));

    return () => {
      cancelled = true;
      mapRef.current = null;
      setLoaded(false);
      map.remove();
    };
    // Mount map once; basemap switches call setStyle below.
  }, [syncData]);

  // Switch between the bundled atlas and the detailed OpenFreeMap vector style
  // without remounting WebGL. Fall back to the atlas if the style cannot load.
  const previousBasemap = useRef<"atlas" | "detailed">("atlas");
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    const previous = previousBasemap.current;
    previousBasemap.current = basemap;
    if (basemap === "detailed") {
      let active = true;
      let styleLoaded = false;
      let timer = 0;
      const cleanup = () => {
        active = false;
        window.clearTimeout(timer);
        map.off("style.load", onStyleLoad);
        map.off("error", onError);
      };
      const fallback = (message: string) => {
        if (!active || styleLoaded) return;
        cleanup();
        setTileNotice(message);
        setBasemap("atlas");
      };
      const onStyleLoad = () => {
        styleLoaded = true;
        window.clearTimeout(timer);
        map.off("error", onError);
      };
      const onError = () => {
        fallback("Detailed map failed to load; showing the bundled atlas.");
      };
      map.on("style.load", onStyleLoad);
      map.on("error", onError);
      timer = window.setTimeout(() => {
        fallback("Detailed map timed out; showing the bundled atlas.");
      }, 9000);
      map.setStyle(buildDetailedMapStyle());
      return cleanup;
    }
    if (previous === "detailed" || map.getSource("openmaptiles")) {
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

  // Persistent name tag beside the selected site marker.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded || !selectedSiteId) return;
    const site = sites.find((item) => item.id === selectedSiteId);
    if (!site) return;
    const element = document.createElement("div");
    element.className =
      "pointer-events-none select-none whitespace-nowrap rounded-[2px] border border-hairline bg-surface/90 px-1.5 py-0.5 text-[11px] leading-none text-ink";
    element.textContent = site.name;
    const marker = new Marker({ element, anchor: "left", offset: [14, 0] })
      .setLngLat([site.lon, site.lat])
      .addTo(map);
    return () => {
      marker.remove();
    };
  }, [loaded, sites, selectedSiteId]);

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
              onClick={() => {
                setTileNotice(null);
                setBasemap("atlas");
              }}
              aria-pressed={basemap === "atlas"}
              title="Bundled 50m atlas, no network required"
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
                setBasemap("detailed");
              }}
              aria-pressed={basemap === "detailed"}
              title="Detailed OpenFreeMap vector map with labels (needs network)"
              className={cn(
                "rounded-[1px] px-2 py-1 transition-colors duration-120",
                basemap === "detailed"
                  ? "bg-surface-raised text-ink"
                  : "text-ink-muted hover:text-ink",
              )}
            >
              Detailed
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
