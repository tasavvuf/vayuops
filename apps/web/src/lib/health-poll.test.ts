import { describe, expect, it } from "vitest";
import {
  HEALTH_OFFLINE_RETRY_MS,
  HEALTH_ONLINE_INTERVAL_MS,
  HEALTH_TIMEOUT_MS,
  nextHealthCheckDelayMs,
} from "./health-poll";

describe("health polling", () => {
  it("waits longer when healthy and retries quickly when offline", () => {
    expect(nextHealthCheckDelayMs("online")).toBe(HEALTH_ONLINE_INTERVAL_MS);
    expect(nextHealthCheckDelayMs("checking")).toBe(HEALTH_ONLINE_INTERVAL_MS);
    expect(nextHealthCheckDelayMs("offline")).toBe(HEALTH_OFFLINE_RETRY_MS);
    expect(HEALTH_OFFLINE_RETRY_MS).toBeLessThan(HEALTH_ONLINE_INTERVAL_MS);
  });

  it("allows enough time for a free-tier instance to wake up", () => {
    expect(HEALTH_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });
});
