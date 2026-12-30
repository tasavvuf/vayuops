import { Suspense } from "react";
import { DispatchView } from "@/components/dispatch-view";

export default function Home() {
  return (
    <Suspense
      fallback={
        <div className="hairline-grid flex h-full items-center justify-center">
          <span className="rounded-[2px] border border-hairline bg-surface px-3 py-1.5 font-mono-data text-[11px] tracking-[0.06em] text-ink-muted uppercase">
            Loading dispatch…
          </span>
        </div>
      }
    >
      <DispatchView />
    </Suspense>
  );
}
