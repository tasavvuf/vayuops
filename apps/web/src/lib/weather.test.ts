import { describe, expect, it } from "vitest";
import { latestSnapshot, snapshotCompleteness, weatherSeries } from "./weather";
import type { WeatherSnapshot } from "./types";

function snapshot(
  id: string,
  observedAt: string,
  values: Partial<WeatherSnapshot> = {},
): WeatherSnapshot {
  return {
    id,
    site_id: "site-a",
    observed_at: observedAt,
    temp_c: 28,
    wind_kmh: 18,
    wind_gust_kmh: 30,
    precip_mm: 0,
    pressure_hpa: 1008,
    visibility_m: 9000,
    weather_code: 1,
    source: "open_meteo",
    ...values,
  };
}

describe("latestSnapshot", () => {
  it("picks the newest timestamp regardless of input order", () => {
    const rows = [
      snapshot("b", "2026-12-30T09:00:00Z"),
      snapshot("c", "2026-12-30T11:00:00Z"),
      snapshot("a", "2026-12-30T08:00:00Z"),
    ];
    expect(latestSnapshot(rows)?.id).toBe("c");
    expect(latestSnapshot([])).toBeNull();
  });

  it("handles equal timestamps and invalid dates", () => {
    const rows = [
      snapshot("first", "2026-12-30T09:00:00Z"),
      snapshot("second", "2026-12-30T09:00:00Z"),
      snapshot("bad", "not-a-date"),
    ];
    expect(latestSnapshot(rows)?.id).toBe("second");
  });
});

describe("weatherSeries", () => {
  it("sorts ascending and clips to the latest N points", () => {
    const rows = [
      snapshot("t3", "2026-12-30T11:00:00Z", { wind_kmh: 30 }),
      snapshot("t1", "2026-12-30T09:00:00Z", { wind_kmh: 10 }),
      snapshot("t4", "2026-12-30T12:00:00Z", { wind_kmh: 40 }),
      snapshot("t2", "2026-12-30T10:00:00Z", { wind_kmh: 20 }),
    ];
    const series = weatherSeries(rows, 3);
    expect(series.map((point) => point.id)).toEqual(["t2", "t3", "t4"]);
    expect(series[0]).toMatchObject({
      label: "10:00",
      wind: 20,
      gust: 30,
      precip: 0,
    });
    expect(series[0].fullLabel).toContain("10:00 UTC");
  });

  it("keeps null readings as null instead of zero", () => {
    const series = weatherSeries([
      snapshot("t1", "2026-12-30T09:00:00Z", { wind_gust_kmh: null, precip_mm: null }),
    ]);
    expect(series[0].gust).toBeNull();
    expect(series[0].precip).toBeNull();
  });

  it("returns an empty list for a zero limit", () => {
    expect(weatherSeries([snapshot("t1", "2026-12-30T09:00:00Z")], 0)).toEqual([]);
  });
});

describe("snapshotCompleteness", () => {
  it("counts the six headline readings that are present", () => {
    expect(snapshotCompleteness(null)).toBe(0);
    expect(snapshotCompleteness(snapshot("t1", "2026-12-30T09:00:00Z"))).toBe(6);
    expect(
      snapshotCompleteness(
        snapshot("t2", "2026-12-30T09:00:00Z", {
          pressure_hpa: null,
          visibility_m: null,
          temp_c: Number.NaN,
        }),
      ),
    ).toBe(3);
  });
});
