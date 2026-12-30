"use client";

import { MotionConfig } from "motion/react";
import { Toaster } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider } from "./auth-provider";

/** Client-side providers shared by every route. */
export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delayDuration={200} skipDelayDuration={100}>
        <AuthProvider>{children}</AuthProvider>
        <Toaster
          position="bottom-left"
          duration={5000}
          visibleToasts={3}
          theme="dark"
          toastOptions={{
            style: {
              background: "var(--surface)",
              border: "1px solid var(--hairline)",
              borderRadius: "4px",
              color: "var(--ink)",
              fontSize: "13px",
            },
          }}
        />
      </TooltipProvider>
    </MotionConfig>
  );
}
