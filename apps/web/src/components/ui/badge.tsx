import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

const badgeVariants = cva(
  "group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-[2px] border px-1.5 py-0.5 font-mono text-[11px] leading-none font-medium tracking-[0.06em] whitespace-nowrap uppercase [&_svg]:pointer-events-none [&_svg]:size-3",
  {
    variants: {
      variant: {
        default: "border-warning/35 bg-warning/10 text-warning",
        secondary:
          "border-hairline-strong bg-surface-raised text-ink-muted",
        destructive:
          "border-critical/35 bg-critical/10 text-critical-ink",
        outline:
          "border-hairline-strong bg-transparent text-ink-muted",
        ghost:
          "border-transparent bg-transparent text-ink-muted hover:bg-surface-raised hover:text-ink",
        nominal: "border-nominal/35 bg-nominal/10 text-nominal",
        warning: "border-warning/35 bg-warning/10 text-warning",
        critical: "border-critical/35 bg-critical/10 text-critical-ink",
        link: "border-transparent bg-transparent text-warning underline-offset-4 hover:underline",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
