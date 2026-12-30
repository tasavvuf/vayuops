import { describe, expect, it } from "vitest";
import {
  geometryCentroid,
  geometryPoints,
  haversineKm,
  hazardTone,
  hazardsToGeoJson,
  nearestHazardToSite,
  riskToneFromClass,
  riskToneTextVar,
  riskToneVar,
  sitesBounds,
  sitesToGeoJson,
} from "./hazard";
import type { HazardEvent, Site } from "./types";

const mundra: Site = {
  id: "site-mundra",
  name: "Mundra Port",
  site_type: "port",
  lat: 22.752955,
  lon: 69.6847193,
  risk_thresholds: {},
  webhook_url: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const rotterdam: Site = {
  ...mundra,
  id: "site-rotterdam",
  name: "Rotterdam Europort",
  lat: 51.9543525,
  lon: 4.0197987,
};

const storm: HazardEvent = {
  id: "hz-1",
  source: "nasa_eonet",
  external_id: "EONET_1",
  category: "severeStorms",
  title: "Tropical Cyclone Test",
  severity: 2,
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [68, 21],
        [70, 21],
        [70, 23],
        [68, 23],
        [68, 21],
      ],
    ],
  },
  occurred_at: "2026-12-29T12:00:00Z",
  closed_at: null,
  source_url: null,
};

const firePoint: HazardEvent = {
  ...storm,
  id: "hz-2",
  external_id: "EONET_2",
  category: "wildfires",
  title: null,
  severity: null,
  geometry: { type: "Point", coordinates: [4.5, 52] },
};

describe("haversineKm", () => {
  it("returns zero for the same point and is symmetric", () => {
    expect(haversineKm({ lat: 10, lon: 20 }, { lat: 10, lon: 20 })).toBe(0);
    const a = haversineKm({ lat: 22.75, lon: 69.68 }, { lat: 51.95, lon: 4.02 });
    const b = haversineKm({ lat: 51.95, lon: 4.02 }, { lat: 22.75, lon: 69.68 });
    expect(a).toBeCloseTo(b, 9);
    expect(a).toBeGreaterThan(6000);
    expect(a).toBeLessThan(7000);
  });

  it("matches one degree of latitude within a meter-ish", () => {
    const km = haversineKm({ lat: 0, lon: 0 }, { lat: 1, lon: 0 });
    expect(km).toBeCloseTo(111.195, 2);
  });
});

describe("geometry helpers", () => {
  it("reads point and polygon coordinates and averages polygon exteriors", () => {
    expect(geometryPoints({ type: "Point", coordinates: [72.8, 19.0] })).toEqual([[72.8, 19]]);
    expect(geometryPoints(storm.geometry)).toHaveLength(5);
    expect(geometryPoints(null)).toEqual([]);
    expect(geometryCentroid({ type: "Point", coordinates: [72.8, 19.0] })).toEqual({
      lat: 19,
      lon: 72.8,
    });
    // Closed ring repeats the first vertex; the mean includes it like any other vertex.
    const centroid = geometryCentroid(storm.geometry);
    expect(centroid?.lat).toBeCloseTo(21.8, 6);
    expect(centroid?.lon).toBeCloseTo(68.8, 6);
  });

  it("returns null for geometry with no usable coordinates", () => {
    expect(geometryCentroid({ type: "Polygon", coordinates: [] })).toBeNull();
    expect(geometryCentroid({ type: "Point", coordinates: ["x", "y"] as unknown as number[] })).toBeNull();
  });

  it("finds the nearest hazard to a site by centroid distance", () => {
    const near = nearestHazardToSite(mundra, [firePoint, storm]);
    expect(near?.hazard.id).toBe("hz-1");
    expect(near?.distanceKm).toBeLessThan(400);
    const none = nearestHazardToSite(mundra, []);
    expect(none).toBeNull();
  });
});

describe("risk tone helpers", () => {
  it("maps classes to labels and CSS variables", () => {
    expect(riskToneFromClass(0)).toBe("nominal");
    expect(riskToneFromClass(1)).toBe("watch");
    expect(riskToneFromClass(2)).toBe("severe");
    expect(riskToneFromClass(null)).toBe("unknown");
    expect(riskToneFromClass(7)).toBe("unknown");
    expect(riskToneVar("watch")).toBe("var(--warning)");
    expect(riskToneTextVar("severe")).toBe("var(--critical-ink)");
    expect(riskToneTextVar("nominal")).toBe("var(--nominal)");
  });

  it("derives hazard tones from EONET severity", () => {
    expect(hazardTone({ severity: 2 })).toBe("severe");
    expect(hazardTone({ severity: 1 })).toBe("watch");
    expect(hazardTone({ severity: null })).toBe("watch");
  });
});

describe("GeoJSON builders", () => {
  it("builds site point features with risk tone and selection flags", () => {
    const collection = sitesToGeoJson([mundra, rotterdam], new Map([["site-mundra", 2 as const]]), "site-mundra");
    expect(collection.type).toBe("FeatureCollection");
    expect(collection.features).toHaveLength(2);
    const first = collection.features[0];
    expect(first.geometry).toEqual({ type: "Point", coordinates: [69.6847193, 22.752955] });
    expect(first.properties).toMatchObject({
      id: "site-mundra",
      risk_class: 2,
      risk_tone: "severe",
      selected: true,
    });
    expect(collection.features[1].properties.risk_tone).toBe("unknown");
    expect(collection.features[1].properties.selected).toBe(false);
  });

  it("builds hazard features for points and polygons and skips other geometry", () => {
    const lineHazard: HazardEvent = {
      ...storm,
      id: "hz-line",
      geometry: { type: "LineString" as unknown as "Point", coordinates: [[0, 0], [1, 1]] },
    };
    const collection = hazardsToGeoJson([storm, firePoint, lineHazard]);
    expect(collection.features.map((f) => f.properties.id)).toEqual(["hz-1", "hz-2"]);
    expect(collection.features[0].properties.title).toBe("Tropical Cyclone Test");
    expect(collection.features[0].properties.tone).toBe("severe");
    expect(collection.features[1].properties.title).toBe("wildfires");
    expect(collection.features[1].properties.tone).toBe("watch");
  });

  it("computes bounds for fitting the map", () => {
    expect(sitesBounds([])).toBeNull();
    expect(sitesBounds([mundra, rotterdam])).toEqual([
      [4.0197987, 22.752955],
      [69.6847193, 51.9543525],
    ]);
    expect(sitesBounds([mundra])).toEqual([
      [69.6847193, 22.752955],
      [69.6847193, 22.752955],
    ]);
  });
});
