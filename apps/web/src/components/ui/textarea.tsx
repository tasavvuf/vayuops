import * as React from "react"
import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-20 w-full rounded-[2px] border border-hairline-strong bg-surface-sunken px-2.5 py-2 text-sm text-ink transition-colors outline-none placeholder:text-ink-faint focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-critical",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
