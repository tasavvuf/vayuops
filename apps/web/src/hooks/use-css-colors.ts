"use client";

import { useEffect, useState } from "react";

/**
 * Read resolved CSS custom properties from `:root` for canvas/WebGL components
 * that cannot use `var(--token)` strings. Pass token names as rest arguments.
 */
export function useCssColors(...names: string[]): Record<string, string> | null {
  const key = names.join("|");
  const [colors, setColors] = useState<Record<string, string> | null>(null);

  useEffect(() => {
    const styles = getComputedStyle(document.documentElement);
    const next: Record<string, string> = {};
    for (const name of key.split("|")) {
      next[name] = styles.getPropertyValue(name).trim();
    }
    const frame = window.requestAnimationFrame(() => setColors(next));
    return () => window.cancelAnimationFrame(frame);
  }, [key]);

  return colors;
}
