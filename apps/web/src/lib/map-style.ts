import type { StyleSpecification } from "maplibre-gl";

/**
 * Detailed vector basemap built from OpenFreeMap (OpenMapTiles schema) and
 * toned to the Oceanic Barometer palette: matte charcoal land, deep teal
 * water, hairline boundaries, and muted English place labels. No sprites or
 * road shields so the operational markers stay the loudest thing on screen.
 */
export const DETAILED_MAP_STYLE_URL = "https://tiles.openfreemap.org/planet";
export const DETAILED_MAP_GLYPHS_URL = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";

const CHARCOAL_LAND = "#1a1e1f";
const DEEP_WATER = "#0f1618";
const MUTED_LABEL = "#8b8f90";
const SOFT_LABEL = "#a6a9a9";
const LABEL_HALO = "#15191a";

type Filter = unknown[];

const polygon: Filter = ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], true, false];
const line: Filter = ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false];
const point: Filter = ["match", ["geometry-type"], ["MultiPoint", "Point"], true, false];

const englishName = [
  "coalesce",
  ["get", "name_en"],
  ["get", "name:latin"],
  ["get", "name"],
];

export function buildDetailedMapStyle(): StyleSpecification {
  const style = {
    version: 8,
    name: "VayuOps Oceanic Barometer",
    glyphs: DETAILED_MAP_GLYPHS_URL,
    sources: {
      openmaptiles: {
        type: "vector",
        url: DETAILED_MAP_STYLE_URL,
      },
    },
    layers: [
      {
        id: "background",
        type: "background",
        paint: { "background-color": CHARCOAL_LAND },
      },
      {
        id: "landcover-glacier",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landcover",
        maxzoom: 8,
        filter: ["all", polygon, ["==", ["get", "subclass"], "glacier"]],
        paint: { "fill-color": "#222829", "fill-opacity": 0.6 },
      },
      {
        id: "landcover-wood",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landcover",
        minzoom: 6,
        filter: ["all", polygon, ["==", ["get", "class"], "wood"]],
        paint: {
          "fill-color": "#1c2222",
          "fill-opacity": ["interpolate", ["linear"], ["zoom"], 6, 0, 9, 0.55],
        },
      },
      {
        id: "landuse-residential",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landuse",
        maxzoom: 10,
        filter: ["all", polygon, ["==", ["get", "class"], "residential"]],
        paint: { "fill-color": "#1d2122", "fill-opacity": 0.5 },
      },
      {
        id: "landuse-park",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "landuse",
        filter: ["all", polygon, ["==", ["get", "class"], "park"]],
        paint: { "fill-color": "#1b211f" },
      },
      {
        id: "water",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "water",
        filter: [
          "all",
          polygon,
          ["!=", ["get", "brunnel"], "tunnel"],
        ],
        paint: {
          "fill-antialias": false,
          "fill-color": DEEP_WATER,
        },
      },
      {
        id: "waterway",
        type: "line",
        source: "openmaptiles",
        "source-layer": "waterway",
        filter: line,
        paint: {
          "line-color": "#2c5f5b",
          "line-opacity": 0.45,
          "line-width": ["interpolate", ["linear"], ["zoom"], 6, 0.3, 12, 1.2],
        },
      },
      {
        id: "boundary-state",
        type: "line",
        source: "openmaptiles",
        "source-layer": "boundary",
        minzoom: 4,
        filter: ["all", ["==", ["get", "admin_level"], 4]],
        paint: {
          "line-color": "rgba(242,241,237,0.10)",
          "line-dasharray": [2, 3],
          "line-width": ["interpolate", ["linear"], ["zoom"], 4, 0.5, 10, 1],
        },
      },
      {
        id: "boundary-country",
        type: "line",
        source: "openmaptiles",
        "source-layer": "boundary",
        filter: ["all", ["==", ["get", "admin_level"], 2]],
        paint: {
          "line-color": "rgba(242,241,237,0.20)",
          "line-width": ["interpolate", ["linear"], ["zoom"], 2, 0.6, 8, 1.1],
        },
      },
      {
        id: "road-major",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        minzoom: 8,
        filter: [
          "all",
          line,
          ["match", ["get", "class"], ["motorway", "trunk", "primary"], true, false],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "rgba(242,241,237,0.10)",
          "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.3, 12, 1.4, 16, 3],
        },
      },
      {
        id: "road-minor",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        minzoom: 11,
        filter: [
          "all",
          line,
          ["match", ["get", "class"], ["secondary", "tertiary", "minor", "service"], true, false],
        ],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "rgba(242,241,237,0.06)",
          "line-width": ["interpolate", ["linear"], ["zoom"], 11, 0.3, 15, 1.6],
        },
      },
      {
        id: "building",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "building",
        minzoom: 13,
        filter: polygon,
        paint: {
          "fill-color": "#202425",
          "fill-opacity": 0.8,
        },
      },
      {
        id: "water-name",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "water_name",
        minzoom: 1,
        maxzoom: 8,
        filter: line,
        layout: {
          "symbol-placement": "line",
          "symbol-spacing": 600,
          "text-field": englishName,
          "text-font": ["Noto Sans Regular"],
          "text-letter-spacing": 0.16,
          "text-rotation-alignment": "map",
          "text-size": ["interpolate", ["linear"], ["zoom"], 1, 9.5, 5, 11],
          "text-transform": "uppercase",
        },
        paint: {
          "text-color": "#617f7c",
          "text-halo-color": DEEP_WATER,
          "text-halo-width": 1,
          "text-opacity": 0.8,
        },
      },
      {
        id: "place-state",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        minzoom: 4,
        maxzoom: 9,
        filter: ["all", point, ["==", ["get", "class"], "state"]],
        layout: {
          "text-field": englishName,
          "text-font": ["Noto Sans Regular"],
          "text-letter-spacing": 0.08,
          "text-size": 10,
          "text-transform": "uppercase",
        },
        paint: {
          "text-color": "#6d7172",
          "text-halo-color": LABEL_HALO,
          "text-halo-width": 1.1,
        },
      },
      {
        id: "place-country",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        minzoom: 1,
        maxzoom: 8,
        filter: ["all", point, ["==", ["get", "class"], "country"]],
        layout: {
          "text-field": englishName,
          "text-font": ["Noto Sans Regular"],
          "text-letter-spacing": 0.12,
          "text-size": ["interpolate", ["linear"], ["zoom"], 1, 9.5, 4, 12],
          "text-transform": "uppercase",
        },
        paint: {
          "text-color": MUTED_LABEL,
          "text-halo-color": LABEL_HALO,
          "text-halo-width": 1.3,
        },
      },
      {
        id: "place-city-major",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        minzoom: 2.5,
        maxzoom: 13,
        filter: [
          "all",
          point,
          ["match", ["get", "class"], ["city"], true, false],
          ["<=", ["get", "rank"], 4],
        ],
        layout: {
          "text-field": englishName,
          "text-font": ["Noto Sans Regular"],
          "text-size": ["interpolate", ["linear"], ["zoom"], 3, 10, 8, 12.5],
        },
        paint: {
          "text-color": SOFT_LABEL,
          "text-halo-color": LABEL_HALO,
          "text-halo-width": 1.1,
        },
      },
      {
        id: "place-city-minor",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        minzoom: 6,
        maxzoom: 14,
        filter: [
          "all",
          point,
          ["match", ["get", "class"], ["city", "town"], true, false],
          [">", ["get", "rank"], 4],
        ],
        layout: {
          "text-field": englishName,
          "text-font": ["Noto Sans Regular"],
          "text-size": ["interpolate", ["linear"], ["zoom"], 6, 10, 11, 12],
          "text-transform": "uppercase",
        },
        paint: {
          "text-color": "#7d8182",
          "text-halo-color": LABEL_HALO,
          "text-halo-width": 1,
        },
      },
    ],
  };
  return style as unknown as StyleSpecification;
}
