"use client";

import { useId } from "react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { REASON_LABELS, REASON_TAGS } from "@/lib/schemas";
import type { FeedbackReasonTag } from "@/lib/types";
import { cn } from "@/lib/utils";

export function ReasonTagPicker({
  value,
  onChange,
  disabled = false,
  legend = "Reason tag",
}: {
  value: FeedbackReasonTag | null;
  onChange: (tag: FeedbackReasonTag) => void;
  disabled?: boolean;
  legend?: string;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0">
      <legend className="label-caps mb-1.5">{legend}</legend>
      <div role="radiogroup" aria-label={legend} className="flex flex-wrap gap-1.5">
        {REASON_TAGS.map((tag) => {
          const checked = value === tag;
          return (
            <button
              key={tag}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={disabled}
              onClick={() => onChange(tag)}
              className={cn(
                "inline-flex min-h-8 items-center rounded-[2px] border px-2.5 py-1 font-mono-data text-[11px] tracking-[0.04em] uppercase transition-colors duration-120 pointer-coarse:min-h-11",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
                checked
                  ? "border-warning/60 bg-warning/10 text-warning"
                  : "border-hairline bg-surface-sunken text-ink-muted hover:border-hairline-strong hover:text-ink",
                disabled && "cursor-not-allowed opacity-60",
              )}
            >
              {REASON_LABELS[tag]}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

export function NotesField({
  value,
  onChange,
  disabled = false,
  placeholder = "Optional context for reviewers and eval export",
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const id = useId();
  const length = value.length;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={id} className="text-[12px] text-ink-muted">
          Reviewer notes
        </Label>
        <span
          className={cn(
            "font-mono-data text-[10px] tabular-nums",
            length > 1800 ? "text-warning" : "text-ink-faint",
          )}
        >
          {length}/2000
        </span>
      </div>
      <Textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={2000}
        rows={3}
        disabled={disabled}
        placeholder={placeholder}
        className="min-h-20 text-[13px]"
      />
    </div>
  );
}
