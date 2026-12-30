import { formatDateTimeUtc, formatUtc } from "./format";
import type { WeatherSnapshot } from "./types";

/** Helpers for the 24-point weather strip and snapshot headline. */

export interface WeatherSeriesPoint {
  id: string;
  /** Short `HH:MM UTC` tick label. */
  label: string;
  /** Full timestamp for tooltips. */
  fullLabel: string;
  /** ISO timestamp for ordering and keys. */
  observedAt: string;
  wind: number | null;
  gust: number | null;
  precip: number | null;
}

function timeValue(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

/** Latest snapshot by `observed_at`, or null for an empty list. */
export function latestSnapshot(
  snapshots: readonly WeatherSnapshot[],
): WeatherSnapshot | null {
  let latest: WeatherSnapshot | null = null;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const snapshot of snapshots) {
    const parsed = timeValue(snapshot.observed_at);
    const time = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    if (!latest || time >= latestTime) {
      latest = snapshot;
      latestTime = time;
    }
  }
  return latest;
}

/** Sorted ascending, clipped to the latest `limit` points. */
export function weatherSeries(
  snapshots: readonly WeatherSnapshot[],
  limit = 24,
): WeatherSeriesPoint[] {
  const sorted = [...snapshots].sort((a, b) => {
    const left = timeValue(a.observed_at);
    const right = timeValue(b.observed_at);
    const leftKey = Number.isNaN(left) ? 0 : left;
    const rightKey = Number.isNaN(right) ? 0 : right;
    if (leftKey !== rightKey) return leftKey - rightKey;
    return a.id.localeCompare(b.id);
  });
  const window = limit > 0 ? sorted.slice(-limit) : [];
  return window.map((snapshot) => ({
    id: snapshot.id,
    label: formatUtc(snapshot.observed_at).replace(" UTC", ""),
    fullLabel: formatDateTimeUtc(snapshot.observed_at),
    observedAt: snapshot.observed_at,
    wind: snapshot.wind_kmh,
    gust: snapshot.wind_gust_kmh,
    precip: snapshot.precip_mm,
  }));
}

/** Compact descriptor of which station/model fields a snapshot carries. */
export function snapshotCompleteness(snapshot: WeatherSnapshot | null): number {
  if (!snapshot) return 0;
  const fields = [
    snapshot.temp_c,
    snapshot.wind_kmh,
    snapshot.wind_gust_kmh,
    snapshot.precip_mm,
    snapshot.pressure_hpa,
    snapshot.visibility_m,
  ];
  return fields.filter((value) => typeof value === "number" && Number.isFinite(value)).length;
}
