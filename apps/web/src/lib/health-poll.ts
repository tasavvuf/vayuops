/** Health polling constants tuned for Render free-tier cold starts. */
export const HEALTH_TIMEOUT_MS = 30_000;
export const HEALTH_ONLINE_INTERVAL_MS = 30_000;
export const HEALTH_OFFLINE_RETRY_MS = 5_000;

export type HealthPollStatus = "checking" | "online" | "offline";

/** Retry faster after a timeout so a waking instance flips back to online quickly. */
export function nextHealthCheckDelayMs(status: HealthPollStatus): number {
  return status === "offline" ? HEALTH_OFFLINE_RETRY_MS : HEALTH_ONLINE_INTERVAL_MS;
}
