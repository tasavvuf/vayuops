"use client";

import { useEffect, useState, type RefObject } from "react";

/**
 * Tracks whether a section is near the viewport and the browser tab is visible.
 * Used to mount at most one heavy WebGL canvas at a time on the showcase page.
 */
export function useInViewMount(
  ref: RefObject<HTMLElement | null>,
  rootMargin = "120px 0px",
): boolean {
  const [active, setActive] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let intersecting = false;

    const update = () => {
      setActive(intersecting && document.visibilityState === "visible");
    };

    const observer = new IntersectionObserver(
      (entries) => {
        intersecting = entries.some((entry) => entry.isIntersecting);
        update();
      },
      { rootMargin, threshold: 0.01 },
    );
    observer.observe(node);
    document.addEventListener("visibilitychange", update);

    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [ref, rootMargin]);

  return active;
}
