import type { Site } from "./types";

/** Equirectangular coordinate math and webhook helpers for /onboarding. */

export const LAT_TICKS = [60, 30, 0, -30, -60] as const;
export const LON_TICKS = [-120, -60, 0, 60, 120] as const;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clampLat(lat: number): number {
  return clamp(lat, -90, 90);
}

export function clampLon(lon: number): number {
  return clamp(lon, -180, 180);
}

/** Round coordinates to 3 decimals (~110 m at the equator). */
export function roundCoord(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Convert normalized pad fractions (0..1 from top-left) to lat/lon degrees. */
export function fractionToLatLon(fx: number, fy: number): { lat: number; lon: number } {
  const x = clamp(fx, 0, 1);
  const y = clamp(fy, 0, 1);
  return {
    lat: roundCoord(90 - y * 180),
    lon: roundCoord(x * 360 - 180),
  };
}

/** Convert lat/lon degrees to CSS percentage coordinates on the pad. */
export function latLonToPercent(lat: number, lon: number): { left: number; top: number } {
  return {
    left: ((clampLon(lon) + 180) / 360) * 100,
    top: ((90 - clampLat(lat)) / 180) * 100,
  };
}

/** Move coordinates by a degree delta, clamping latitude and wrapping longitude. */
export function nudgeLatLon(
  lat: number,
  lon: number,
  dLat: number,
  dLon: number,
): { lat: number; lon: number } {
  let nextLon = lon + dLon;
  if (nextLon > 180) nextLon = -180 + (nextLon - 180);
  if (nextLon < -180) nextLon = 180 + (nextLon + 180);
  return {
    lat: roundCoord(clampLat(lat + dLat)),
    lon: roundCoord(clampLon(nextLon)),
  };
}

export function formatLatTick(lat: number): string {
  if (lat === 0) return "0°";
  return `${Math.abs(lat)}°${lat > 0 ? "N" : "S"}`;
}

export function formatLonTick(lon: number): string {
  if (lon === 0) return "0°";
  return `${Math.abs(lon)}°${lon > 0 ? "E" : "W"}`;
}

/** 24 random bytes encoded as 48 lowercase hex characters (satisfies >=16 char rule). */
export function generateWebhookSecret(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function defaultEndpointName(site: Pick<Site, "name"> | null): string {
  if (!site?.name.trim()) return "Ops webhook";
  const candidate = `${site.name.trim()} ops webhook`;
  return candidate.slice(0, 120);
}
