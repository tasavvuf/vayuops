import type { HazardEvent, HazardGeometry, RiskClass, Site } from "./types";

/** Geography helpers for the dispatch map and site inspector. */

export interface LatLon {
  lat: number;
  lon: number;
}

export const EARTH_RADIUS_KM = 6371.0088;

export function haversineKm(a: LatLon, b: LatLon): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const lat1 = a.lat * toRad;
  const lat2 = b.lat * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

function collectLonLat(value: unknown, out: Array<[number, number]>): void {
  if (!Array.isArray(value)) return;
  if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number") {
    if (Number.isFinite(value[0]) && Number.isFinite(value[1])) out.push([value[0], value[1]]);
    return;
  }
  for (const child of value) collectLonLat(child, out);
}

/** All [lon, lat] pairs found in a geometry, in document order. */
export function geometryPoints(geometry: HazardGeometry | null | undefined): Array<[number, number]> {
  if (!geometry || !geometry.coordinates) return [];
  const out: Array<[number, number]> = [];
  collectLonLat(geometry.coordinates, out);
  return out;
}

/**
 * Mean of the geometry's points. Good enough to place a point hazard or to
 * label a polygon; large polygons are sampled evenly so the map stays cheap.
 */
export function geometryCentroid(geometry: HazardGeometry | null | undefined): LatLon | null {
  const points = geometryPoints(geometry);
  if (points.length === 0) return null;
  const step = Math.max(1, Math.ceil(points.length / 256));
  let lon = 0;
  let lat = 0;
  let count = 0;
  for (let i = 0; i < points.length; i += step) {
    lon += points[i][0];
    lat += points[i][1];
    count += 1;
  }
  return count === 0 ? null : { lat: lat / count, lon: lon / count };
}

export interface HazardDistance {
  hazard: HazardEvent;
  distanceKm: number;
  centroid: LatLon;
}

/** Nearest open hazard to a point, by great-circle distance to each hazard centroid. */
export function nearestHazard(point: LatLon, hazards: readonly HazardEvent[]): HazardDistance | null {
  let best: HazardDistance | null = null;
  for (const hazard of hazards) {
    const centroid = geometryCentroid(hazard.geometry);
    if (!centroid) continue;
    const distanceKm = haversineKm(point, centroid);
    if (!best || distanceKm < best.distanceKm) best = { hazard, distanceKm, centroid };
  }
  return best;
}

export function nearestHazardToSite(
  site: Pick<Site, "lat" | "lon">,
  hazards: readonly HazardEvent[],
): HazardDistance | null {
  return nearestHazard({ lat: site.lat, lon: site.lon }, hazards);
}

export type RiskTone = "nominal" | "watch" | "severe" | "unknown";

export function riskToneFromClass(riskClass: number | null | undefined): RiskTone {
  if (riskClass === 0) return "nominal";
  if (riskClass === 1) return "watch";
  if (riskClass === 2) return "severe";
  return "unknown";
}

export const RISK_TONE_LABEL: Record<RiskTone, string> = {
  nominal: "NOMINAL",
  watch: "WATCH",
  severe: "SEVERE",
  unknown: "UNSCORED",
};

/** CSS variable for fills and map markers. */
export function riskToneVar(tone: RiskTone): string {
  switch (tone) {
    case "nominal":
      return "var(--nominal)";
    case "watch":
      return "var(--warning)";
    case "severe":
      return "var(--critical)";
    default:
      return "var(--ink-muted)";
  }
}

/** CSS variable for small text; severe switches to the lighter crimson ink. */
export function riskToneTextVar(tone: RiskTone): string {
  if (tone === "severe") return "var(--critical-ink)";
  return riskToneVar(tone);
}

export interface SiteFeatureProperties {
  id: string;
  name: string;
  site_type: string;
  risk_class: RiskClass | null;
  risk_tone: RiskTone;
  selected: boolean;
}

export interface SiteFeatureCollection {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: { type: "Point"; coordinates: [number, number] };
    properties: SiteFeatureProperties;
  }>;
}

export function sitesToGeoJson(
  sites: readonly Site[],
  riskBySite: ReadonlyMap<string, RiskClass | null>,
  selectedSiteId: string | null,
): SiteFeatureCollection {
  return {
    type: "FeatureCollection",
    features: sites.map((site) => {
      const riskClass = riskBySite.get(site.id) ?? null;
      return {
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates: [site.lon, site.lat] as [number, number] },
        properties: {
          id: site.id,
          name: site.name,
          site_type: site.site_type,
          risk_class: riskClass,
          risk_tone: riskToneFromClass(riskClass),
          selected: site.id === selectedSiteId,
        },
      };
    }),
  };
}

export interface HazardFeatureProperties {
  id: string;
  title: string;
  category: string;
  severity: number | null;
  source: string;
  occurred_at: string;
  tone: RiskTone;
}

export interface HazardFeatureCollection {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: { type: "Point" | "Polygon"; coordinates: unknown };
    properties: HazardFeatureProperties;
  }>;
}

export function hazardTone(hazard: Pick<HazardEvent, "severity">): RiskTone {
  if (hazard.severity !== null && hazard.severity >= 2) return "severe";
  return "watch";
}

/** Only Point and Polygon geometry can be drawn by the console map. */
export function hazardsToGeoJson(hazards: readonly HazardEvent[]): HazardFeatureCollection {
  const features: HazardFeatureCollection["features"] = [];
  for (const hazard of hazards) {
    const geometry = hazard.geometry;
    if (!geometry) continue;
    if (geometry.type !== "Point" && geometry.type !== "Polygon") continue;
    if (!Array.isArray(geometry.coordinates)) continue;
    features.push({
      type: "Feature",
      geometry: { type: geometry.type, coordinates: geometry.coordinates },
      properties: {
        id: hazard.id,
        title: hazard.title ?? hazard.category,
        category: hazard.category,
        severity: hazard.severity,
        source: hazard.source,
        occurred_at: hazard.occurred_at,
        tone: hazardTone(hazard),
      },
    });
  }
  return { type: "FeatureCollection", features };
}

export type LngLatBoundsTuple = [[number, number], [number, number]];

/** Bounding box for fitting the map to all sites, or null when there are none. */
export function sitesBounds(sites: readonly Pick<Site, "lat" | "lon">[]): LngLatBoundsTuple | null {
  if (sites.length === 0) return null;
  let minLon = sites[0].lon;
  let maxLon = sites[0].lon;
  let minLat = sites[0].lat;
  let maxLat = sites[0].lat;
  for (const site of sites) {
    minLon = Math.min(minLon, site.lon);
    maxLon = Math.max(maxLon, site.lon);
    minLat = Math.min(minLat, site.lat);
    maxLat = Math.max(maxLat, site.lat);
  }
  return [
    [minLon, minLat],
    [maxLon, maxLat],
  ];
}
