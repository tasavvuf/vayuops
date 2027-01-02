import { feature } from "topojson-client";
import countriesTopology from "world-atlas/countries-50m.json";

/**
 * Local vector basemap built from bundled Natural Earth 50m boundaries.
 * 50m keeps coastlines and islands readable at dispatch zoom levels while
 * still making zero external CDN calls, so the map renders immediately even
 * when tile servers are blocked or unreachable.
 */

export interface GeoJsonLineString {
  type: "Feature";
  properties: Record<string, boolean | number | string>;
  geometry: {
    type: "LineString";
    coordinates: Array<[number, number]>;
  };
}

export interface GeoJsonCollection {
  type: "FeatureCollection";
  features: Array<Record<string, unknown>>;
}

type RawTopology = Parameters<typeof feature>[0] & {
  objects: {
    countries: Parameters<typeof feature>[1];
    land: Parameters<typeof feature>[1];
  };
};

const topology = countriesTopology as unknown as RawTopology;

let cachedLand: GeoJsonCollection | null = null;
let cachedCountries: GeoJsonCollection | null = null;
let cachedGraticule: GeoJsonCollection | null = null;

export function getWorldLandGeoJson(): GeoJsonCollection {
  if (!cachedLand) {
    cachedLand = feature(topology, topology.objects.land) as unknown as GeoJsonCollection;
  }
  return cachedLand;
}

export function getWorldCountriesGeoJson(): GeoJsonCollection {
  if (!cachedCountries) {
    cachedCountries = feature(
      topology,
      topology.objects.countries,
    ) as unknown as GeoJsonCollection;
  }
  return cachedCountries;
}

/** 30° latitude/longitude graticule lines matching the Oceanic Barometer palette. */
// 50m countries-50m includes both `objects.land` and `objects.countries`.
export function getGraticuleGeoJson(): GeoJsonCollection {
  if (cachedGraticule) return cachedGraticule;
  const features: GeoJsonLineString[] = [];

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

  cachedGraticule = {
    type: "FeatureCollection",
    features: features as unknown as Array<Record<string, unknown>>,
  };
  return cachedGraticule;
}
