import { Suspense } from "react";
import type { Metadata } from "next";
import { DispatchView } from "@/components/dispatch-view";

export const metadata: Metadata = {
  title: "Dispatch console",
};

export default function ConsolePage() {
  return (
    <Suspense
      fallback={
        <div className="hairline-grid flex h-full items-center justify-center bg-canvas">
          <span className="text-[12px] text-ink-muted">Loading dispatch console…</span>
        </div>
      }
    >
      <DispatchView />
    </Suspense>
  );
}
