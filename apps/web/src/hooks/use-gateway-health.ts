"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { gateway } from "@/lib/gateway";
import {
  HEALTH_TIMEOUT_MS,
  nextHealthCheckDelayMs,
  type HealthPollStatus,
} from "@/lib/health-poll";

export type GatewayStatus = HealthPollStatus;

/**
 * Polls the gateway `/health` endpoint while the tab is visible. The timeout
 * leaves room for Render free-tier cold starts, and offline checks retry every
 * few seconds instead of waiting a full interval.
 */
export function useGatewayHealth(enabled = true): {
  status: GatewayStatus;
  check: () => void;
  checkedAt: number | null;
} {
  const [status, setStatus] = useState<GatewayStatus>("checking");
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const statusRef = useRef<GatewayStatus>("checking");
  const inFlight = useRef<AbortController | null>(null);
  const runRef = useRef<(() => void) | null>(null);

  const check = useCallback(() => {
    runRef.current?.();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | null = null;

    function schedule(delay: number): void {
      if (cancelled) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(run, delay);
    }

    function finish(next: GatewayStatus, controller: AbortController, timedOut: boolean): void {
      if (cancelled) return;
      // Aborted because a newer check replaced this one: ignore the old result.
      if (controller.signal.aborted && !timedOut) return;
      statusRef.current = next;
      setStatus(next);
      setCheckedAt(Date.now());
    }

    function run(): void {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        schedule(nextHealthCheckDelayMs(statusRef.current));
        return;
      }
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      let timedOut = false;
      const timeout = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, HEALTH_TIMEOUT_MS);

      gateway
        .health(controller.signal)
        .then((body) => finish(body.status === "ok" ? "online" : "offline", controller, timedOut))
        .catch(() => finish("offline", controller, timedOut))
        .finally(() => {
          window.clearTimeout(timeout);
          // A newer check replaced this one; let that request own scheduling.
          if (inFlight.current !== controller) return;
          inFlight.current = null;
          schedule(nextHealthCheckDelayMs(statusRef.current));
        });
    }

    runRef.current = run;
    run();

    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    const onOnline = () => run();
    const onOffline = () => {
      statusRef.current = "offline";
      setStatus("offline");
      setCheckedAt(Date.now());
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      runRef.current = null;
      inFlight.current?.abort();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [enabled]);

  return { status, check, checkedAt };
}
