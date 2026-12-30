"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { gateway } from "@/lib/gateway";

export type GatewayStatus = "checking" | "online" | "offline";

const CHECK_INTERVAL_MS = 30_000;
const CHECK_TIMEOUT_MS = 4_000;

/** Polls the gateway `/health` endpoint while the tab is visible. */
export function useGatewayHealth(enabled = true): {
  status: GatewayStatus;
  check: () => void;
  checkedAt: number | null;
} {
  const [status, setStatus] = useState<GatewayStatus>("checking");
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  const check = useCallback(() => {
    if (!enabled) return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const timer = window.setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    gateway
      .health(controller.signal)
      .then((body) => {
        if (controller.signal.aborted) return;
        setStatus(body.status === "ok" ? "online" : "offline");
        setCheckedAt(Date.now());
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setStatus("offline");
        setCheckedAt(Date.now());
      })
      .finally(() => window.clearTimeout(timer));
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    check();
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") check();
    }, CHECK_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    const onOnline = () => check();
    const onOffline = () => setStatus("offline");
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      inFlight.current?.abort();
    };
  }, [enabled, check]);

  return { status, check, checkedAt };
}
