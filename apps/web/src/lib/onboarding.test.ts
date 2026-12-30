import { describe, expect, it } from "vitest";
import {
  defaultEndpointName,
  formatLatTick,
  formatLonTick,
  fractionToLatLon,
  generateWebhookSecret,
  latLonToPercent,
  nudgeLatLon,
} from "./onboarding";

describe("onboarding coordinate math", () => {
  it("maps pad fractions to equirectangular degrees and clamps bounds", () => {
    expect(fractionToLatLon(0.5, 0.5)).toEqual({ lat: 0, lon: 0 });
    expect(fractionToLatLon(0, 0)).toEqual({ lat: 90, lon: -180 });
    expect(fractionToLatLon(1, 1)).toEqual({ lat: -90, lon: 180 });
    expect(fractionToLatLon(-0.5, 1.5)).toEqual({ lat: -90, lon: -180 });
  });

  it("maps lat/lon back to CSS percentage positions", () => {
    expect(latLonToPercent(0, 0)).toEqual({ left: 50, top: 50 });
    expect(latLonToPercent(90, -180)).toEqual({ left: 0, top: 0 });
    expect(latLonToPercent(-90, 180)).toEqual({ left: 100, top: 100 });
    expect(latLonToPercent(22.84, 69.7)).toMatchObject({
      left: expect.closeTo(69.361, 2),
      top: expect.closeTo(37.311, 2),
    });
  });

  it("nudges latitude with clamping and longitude with wraparound", () => {
    expect(nudgeLatLon(89.5, 179.5, 2, 1)).toEqual({ lat: 90, lon: -179.5 });
    expect(nudgeLatLon(-89.5, -179.5, -2, -1)).toEqual({ lat: -90, lon: 179.5 });
    expect(nudgeLatLon(22.8, 69.7, 0.1, -0.1)).toEqual({ lat: 22.9, lon: 69.6 });
  });

  it("formats axis ticks with hemisphere suffixes", () => {
    expect(formatLatTick(0)).toBe("0°");
    expect(formatLatTick(30)).toBe("30°N");
    expect(formatLatTick(-60)).toBe("60°S");
    expect(formatLonTick(0)).toBe("0°");
    expect(formatLonTick(60)).toBe("60°E");
    expect(formatLonTick(-120)).toBe("120°W");
  });
});

describe("onboarding webhook helpers", () => {
  it("generates hex secrets above the 16-character minimum", () => {
    const first = generateWebhookSecret();
    const second = generateWebhookSecret();
    expect(first).toMatch(/^[0-9a-f]{48}$/);
    expect(second).toMatch(/^[0-9a-f]{48}$/);
    expect(first).not.toBe(second);
  });

  it("derives default endpoint names from the created site", () => {
    expect(defaultEndpointName(null)).toBe("Ops webhook");
    expect(defaultEndpointName({ name: "Mundra Port" })).toBe("Mundra Port ops webhook");
  });
});
