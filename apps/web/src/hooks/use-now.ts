"use client";

import { useSyncExternalStore } from "react";

/**
 * Wall clock truncated to whole seconds.
 *
 * Uses an external store so server and client snapshots differ cleanly: the
 * server snapshot is 0 and components render placeholders until hydration,
 * which keeps timestamps free of hydration mismatches.
 */
function subscribe(onStoreChange: () => void): () => void {
  let timer: number | null = null;
  let cancelled = false;

  const tick = () => {
    if (cancelled) return;
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      onStoreChange();
    }
  };

  const start = () => {
    if (timer !== null) return;
    timer = window.setInterval(tick, 1000);
  };

  const stop = () => {
    if (timer === null) return;
    window.clearInterval(timer);
    timer = null;
  };

  const onVisibility = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "visible") {
      onStoreChange();
      start();
    } else {
      stop();
    }
  };

  if (typeof document === "undefined" || document.visibilityState === "visible") start();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    cancelled = true;
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

function getSnapshot(): number {
  return Math.floor(Date.now() / 1000) * 1000;
}

function getServerSnapshot(): number {
  return 0;
}

/** Milliseconds truncated to the second, or 0 before hydration. */
export function useNowSeconds(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
