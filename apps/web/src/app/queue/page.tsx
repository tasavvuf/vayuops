import type { Metadata } from "next";
import { Suspense } from "react";
import { QueueView } from "@/components/queue/queue-view";

export const metadata: Metadata = {
  title: "Approval queue",
};

export default function QueuePage() {
  return (
    <Suspense
      fallback={
        <div className="hairline-grid flex h-full items-center justify-center">
          <span className="rounded-[2px] border border-hairline bg-surface px-3 py-1.5 font-mono-data text-[11px] tracking-[0.06em] text-ink-muted uppercase">
            Loading queue…
          </span>
        </div>
      }
    >
      <QueueView />
    </Suspense>
  );
}
