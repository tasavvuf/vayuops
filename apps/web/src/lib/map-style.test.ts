import { describe, expect, it } from "vitest";
import {
  DETAILED_MAP_GLYPHS_URL,
  DETAILED_MAP_STYLE_URL,
  buildDetailedMapStyle,
} from "./map-style";

describe("detailed map style", () => {
  const style = buildDetailedMapStyle();

  it("uses the OpenFreeMap vector source and local-free glyph endpoint", () => {
    expect(style.sources.openmaptiles).toMatchObject({
      type: "vector",
      url: DETAILED_MAP_STYLE_URL,
    });
    expect(style.glyphs).toBe(DETAILED_MAP_GLYPHS_URL);
  });

  it("has unique layer ids and the base layers the dispatch map expects", () => {
    const ids = style.layers.map((layer) => layer.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["background", "water", "boundary-country", "place-country", "place-city-major"]) {
      expect(ids).toContain(id);
    }
    // Operational layers are added in code; the basemap must not collide with them.
    for (const id of ["sites", "sites-circle", "hazards", "reticle"]) {
      expect(ids).not.toContain(id);
    }
  });

  it("keeps the charcoal and teal palette instead of neon tile colors", () => {
    const serialized = JSON.stringify(style).toLowerCase();
    expect(serialized).toContain("#0f1618");
    expect(serialized).toContain("#1a1e1f");
    expect(serialized).not.toMatch(/#(?:7c3aed|8b5cf6|06b6d4|22d3ee|a855f7)/);
  });
});
