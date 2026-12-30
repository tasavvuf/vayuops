import type { FeatureCollection, Geometry } from "geojson";
import { feature } from "topojson-client";
import type { GeometryCollection, Topology } from "topojson-specification";
import countriesTopology from "world-atlas/countries-110m.json";

/**
 * Local vector basemap built from bundled Natural Earth 110m boundaries.
 * Zero external CDN calls, so the dispatch map always renders immediately
 * even when tile servers are blocked or unreachable.
 */

type CountriesTopo = Topology<{
  countries: GeometryCollection;
  land: GeometryCollection;
}>;

const topology = countriesTopology as unknown as CountriesTopo;

let cachedLand: FeatureCollection<Geometry> | null = null;
let cachedCountries: FeatureCollection<Geometry> | null = null;
let cachedGraticule: FeatureCollection<Geometry> | null = null;

export function getWorldLandGeoJson(): FeatureCollection<Geometry> {
  if (!cachedLand) {
    cachedLand = feature(topology, topology.objects.land) as unknown as FeatureCollection<Geometry>;
  }
  return cachedLand;
}

export function getWorldCountriesGeoJson(): FeatureCollection<Geometry> {
  if (!cachedCountries) {
    cachedCountries = feature(
      topology,
      topology.objects.countries,
    ) as unknown as FeatureCollection<Geometry>;
  }
  return cachedCountries;
}

/** 30° latitude/longitude graticule lines matching the Oceanic Barometer palette. */
export function getGraticuleGeoJson(): FeatureCollection<Geometry> {
  if (cachedGraticule) return cachedGraticule;
  const features: FeatureCollection<Geometry>["features"] = [];

  for (let lon = -180; lon <= 180; lon += 30) {
    features.push({
      type: "Feature",
      properties: { prime: lon === 0 },
      geometry: {
        type: "LineString",
        coordinates: [
          [lon, -85],
          [lon, 85],
        ],
      },
    });
  }

  for (let lat = -60; lat <= 60; lat += 30) {
    const coords: Array<[number, number]> = [];
    for (let lon = -180; lon <= 180; lon += 10) {
      coords.push([lon, lat]);
    }
    features.push({
      type: "Feature",
      properties: { equator: lat === 0 },
      geometry: {
        type: "LineString",
        coordinates: coords,
      },
    });
  }

  cachedGraticule = { type: "FeatureCollection", features };
  return cachedGraticule;
}
