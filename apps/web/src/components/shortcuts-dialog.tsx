"use client";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const SHORTCUT_GROUPS: Array<{ title: string; rows: Array<{ keys: string[]; label: string; where?: string }> }> = [
  {
    title: "Global",
    rows: [
      { keys: ["/"], label: "Open command palette" },
      { keys: ["?"], label: "Show this shortcut list" },
      { keys: ["g", "h"], label: "Go to showcase overview" },
      { keys: ["g", "d"], label: "Go to dispatch console" },
      { keys: ["g", "a"], label: "Go to approval queue" },
      { keys: ["g", "s"], label: "Go to SOP library" },
      { keys: ["g", "o"], label: "Go to observability" },
      { keys: ["g", "n"], label: "Go to onboarding" },
      { keys: ["Esc"], label: "Close dialog, drawer, or edit mode" },
    ],
  },
  {
    title: "Dispatch map",
    rows: [
      { keys: ["j"], label: "Next site", where: "Dispatch" },
      { keys: ["k"], label: "Previous site", where: "Dispatch" },
    ],
  },
  {
    title: "Approval queue",
    rows: [
      { keys: ["j"], label: "Next run" },
      { keys: ["k"], label: "Previous run" },
      { keys: ["A"], label: "Focus approve control for the open run" },
      { keys: ["E"], label: "Edit the proposed plan as JSON" },
      { keys: ["R"], label: "Reject the run" },
    ],
  },
];

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Shortcuts pause while you type in an input, textarea, or select.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title} aria-label={group.title}>
              <h3 className="label-caps mb-2">{group.title}</h3>
              <dl className="divide-y divide-hairline border-y border-hairline">
                {group.rows.map((row) => (
                  <div key={`${group.title}-${row.label}`} className="flex items-center justify-between gap-4 py-2">
                    <dt className="text-[13px] text-ink">
                      {row.label}
                      {row.where ? (
                        <span className="ml-1.5 text-[11px] text-ink-muted">{row.where}</span>
                      ) : null}
                    </dt>
                    <dd className="flex shrink-0 items-center gap-1">
                      {row.keys.map((key) => (
                        <kbd
                          key={key}
                          className="min-w-6 rounded-[2px] border border-hairline-strong bg-surface-sunken px-1.5 py-0.5 text-center font-mono-data text-[11px] text-ink"
                        >
                          {key}
                        </kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
