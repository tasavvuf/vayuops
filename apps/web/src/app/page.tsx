import { Suspense } from "react";
import { ShowcaseView } from "@/components/showcase/showcase-view";

export default function HomePage() {
  return (
    <Suspense fallback={<div className="min-h-dvh bg-canvas" />}>
      <ShowcaseView />
    </Suspense>
  );
}
