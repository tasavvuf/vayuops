/**
 * Formatting helpers for the operator console.
 *
 * Everything here is deterministic across server and client renders: fixed
 * time zones, fixed locale "en-US" for grouping, and explicit unit suffixes.
 */

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function toDate(value: string | number | Date | null | undefined): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function clockParts(date: Date, timeZone: "UTC" | "IST"): string {
  const shifted =
    timeZone === "IST" ? new Date(date.getTime() + IST_OFFSET_MS) : date;
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/** `14:05 UTC` or `14:05:09 UTC`. */
export function formatUtc(
  value: string | number | Date | null | undefined,
  options: { seconds?: boolean } = {},
): string {
  const date = toDate(value);
  if (!date) return "—";
  const clock = clockParts(date, "UTC");
  const text = options.seconds ? clock : clock.slice(0, 5);
  return `${text} UTC`;
}

/** `19:35 IST` (Asia/Kolkata, UTC+5:30). */
export function formatIst(
  value: string | number | Date | null | undefined,
  options: { seconds?: boolean } = {},
): string {
  const date = toDate(value);
  if (!date) return "—";
  const clock = clockParts(date, "IST");
  const text = options.seconds ? clock : clock.slice(0, 5);
  return `${text} IST`;
}

/** `14:05 UTC · 19:35 IST`. */
export function formatDualTime(
  value: string | number | Date | null | undefined,
): string {
  const date = toDate(value);
  if (!date) return "—";
  return `${formatUtc(date)} · ${formatIst(date)}`;
}

/** `30 Dec 2026` in UTC. */
export function formatDateUtc(
  value: string | number | Date | null | undefined,
): string {
  const date = toDate(value);
  if (!date) return "—";
  return `${pad2(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** `30 Dec 14:05 UTC`. */
export function formatDateTimeUtc(
  value: string | number | Date | null | undefined,
  options: { seconds?: boolean; year?: boolean } = {},
): string {
  const date = toDate(value);
  if (!date) return "—";
  const year = options.year ? ` ${date.getUTCFullYear()}` : "";
  return `${pad2(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]}${year} ${formatUtc(date, options)}`;
}

/** Compact age for stale-data labels: `12s`, `4m`, `3h`, `2d`. */
export function formatAge(
  value: string | number | Date | null | undefined,
  now: number = Date.now(),
): string {
  const date = toDate(value);
  if (!date) return "—";
  const seconds = Math.max(0, Math.round((now - date.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatNumber(
  value: number | null | undefined,
  digits = 0,
  fallback = "—",
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback;
  const rounded = digits < 0 ? value : Number(value.toFixed(digits));
  if (Math.abs(rounded) >= 10_000) {
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(rounded);
  }
  return digits > 0 ? rounded.toFixed(digits) : String(rounded);
}

/** Risk score `0.812` style, two decimals by default. */
export function formatScore(value: number | null | undefined, digits = 2): string {
  return formatNumber(value, digits, "—");
}

export function formatPercent(fraction: number | null | undefined, digits = 0): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return "—";
  return `${formatNumber(fraction * 100, digits)}%`;
}

/** Millisecond durations from trace and latency fields. */
export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(2)} s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes}m ${pad2(seconds)}s`;
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 100) return `$${formatNumber(value, 2)}`;
  if (Math.abs(value) >= 1) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(4)}`;
}

export function formatTokens(value: number | null | undefined): string {
  return formatNumber(value, 0);
}

export function formatKm(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1) return "<1 km";
  return `${formatNumber(value, value < 100 ? 1 : 0)} km`;
}

function compass(value: number, positive: string, negative: string): string {
  const hemisphere = value >= 0 ? positive : negative;
  return `${Math.abs(value).toFixed(3)}° ${hemisphere}`;
}

export function formatLat(lat: number): string {
  return compass(lat, "N", "S");
}

export function formatLon(lon: number): string {
  return compass(lon, "E", "W");
}

export function formatCoordPair(lat: number, lon: number, digits = 3): string {
  return `${lat.toFixed(digits)}°, ${lon.toFixed(digits)}°`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Two-digit countdown style `mm:ss` for elapsed timers. */
export function formatElapsed(startedAt: number | null, now: number): string {
  if (!startedAt) return "00:00";
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${pad2(Math.floor(seconds / 60))}:${pad2(seconds % 60)}`;
}
