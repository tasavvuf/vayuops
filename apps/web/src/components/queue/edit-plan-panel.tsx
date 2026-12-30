"use client";

import { useCallback, useId, useMemo, useState, type KeyboardEvent } from "react";
import { Braces, CheckCircle2, Loader2, RotateCcw, Send, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { parseEditedPlanJson } from "@/lib/decisions";
import { editablePlanFromInterrupt } from "@/lib/schemas";
import type {
  AgentInterruptPayload,
  EditedPlanPayload,
  FeedbackReasonTag,
} from "@/lib/types";
import { NotesField, ReasonTagPicker } from "./decision-meta";

export interface EditPlanPanelProps {
  interrupt: AgentInterruptPayload;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (reasonTag: FeedbackReasonTag, notes: string, payload: EditedPlanPayload) => void;
}

function initialDocument(interrupt: AgentInterruptPayload): string {
  return JSON.stringify(editablePlanFromInterrupt(interrupt), null, 2);
}

/**
 * Inline JSON editor for the draft plan. Validates against the gateway's Zod
 * schema on every change and blocks edits that change nothing.
 */
export function EditPlanPanel({
  interrupt,
  submitting,
  onCancel,
  onSubmit,
}: EditPlanPanelProps) {
  const original = useMemo(() => editablePlanFromInterrupt(interrupt), [interrupt]);
  const [text, setText] = useState(() => initialDocument(interrupt));
  const [reasonTag, setReasonTag] = useState<FeedbackReasonTag | null>(null);
  const [notes, setNotes] = useState("");
  const textareaId = useId();

  const result = useMemo(() => parseEditedPlanJson(text, original), [text, original]);
  const canSubmit = result.ok && reasonTag !== null && !submitting;

  const submit = useCallback(() => {
    if (!result.ok || !reasonTag || submitting) return;
    onSubmit(reasonTag, notes, result.payload);
  }, [notes, onSubmit, reasonTag, result, submitting]);

  const onTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && !submitting) {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };

  const reformat = () => {
    try {
      setText(JSON.stringify(JSON.parse(text), null, 2));
    } catch {
      // Invalid JSON stays as typed; the issue list below explains why.
    }
  };

  return (
    <section
      aria-label="Edit draft plan"
      className="rounded-[4px] border border-warning/40 bg-surface-sunken"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Braces className="size-3.5 text-warning" strokeWidth={1.5} aria-hidden="true" />
        <h3 className="text-[13px] font-medium text-ink">Edit draft plan</h3>
        <Badge variant="warning" className="ml-auto">
          JSON
        </Badge>
      </header>

      <div className="space-y-3 px-3.5 py-3.5">
        <p className="text-[12px] leading-relaxed text-ink-muted">
          The browser validates with the same schema the gateway uses, and the draft is unchanged
          until you send. Sending an edit records the diff, closes the approval gate as{" "}
          <span className="font-mono-data text-[11px] text-warning">edited</span>, and the gateway
          dispatches webhooks for the mutating actions in your edited plan.
        </p>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor={textareaId} className="label-caps">
              Plan JSON
            </label>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={reformat}
                disabled={submitting}
                className="text-ink-muted"
              >
                Reformat
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setText(initialDocument(interrupt))}
                disabled={submitting}
                className="text-ink-muted"
              >
                <RotateCcw className="size-3" strokeWidth={1.5} aria-hidden="true" />
                Reset
              </Button>
            </div>
          </div>
          <textarea
            id={textareaId}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onTextareaKeyDown}
            disabled={submitting}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            rows={18}
            aria-invalid={!result.ok}
            aria-describedby={`${textareaId}-feedback`}
            className="scrollbar-thin block max-h-[46dvh] min-h-[280px] w-full resize-y rounded-[2px] border border-hairline-strong bg-surface px-3 py-2.5 font-mono-data text-[12px] leading-relaxed text-ink transition-colors outline-none placeholder:text-ink-faint focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-critical"
          />
        </div>

        <div id={`${textareaId}-feedback`} aria-live="polite">
          {result.ok ? (
            <div className="rounded-[2px] border border-nominal/35 bg-nominal/[0.06] px-2.5 py-2">
              <p className="flex items-center gap-1.5 text-[12px] text-nominal">
                <CheckCircle2 className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Schema valid
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-ink-muted">Changed:</span>
                {result.changedFields.map((field) => (
                  <Badge key={field} variant="nominal">
                    {field.replace(/_/g, " ")}
                  </Badge>
                ))}
              </div>
            </div>
          ) : (
            <div
              role="alert"
              className="rounded-[2px] border border-critical/40 bg-critical/10 px-2.5 py-2"
            >
              <p className="text-[12px] font-medium text-critical-ink">
                {result.issues.length} {result.issues.length === 1 ? "issue" : "issues"} to fix
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[12px] leading-snug text-critical-ink">
                {result.issues.slice(0, 6).map((issue, index) => (
                  <li key={`${issue.path}-${index}`}>
                    <span className="font-mono-data text-[11px]">{issue.path}</span>{" "}
                    {issue.message}
                  </li>
                ))}
                {result.issues.length > 6 ? (
                  <li className="text-ink-muted">
                    …and {result.issues.length - 6} more
                  </li>
                ) : null}
              </ul>
            </div>
          )}
        </div>

        <ReasonTagPicker
          value={reasonTag}
          onChange={setReasonTag}
          disabled={submitting}
          legend="Reason tag for this edit (required)"
        />

        <NotesField
          value={notes}
          onChange={setNotes}
          disabled={submitting}
          placeholder="What did you change and why?"
        />
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-hairline px-3.5 py-3">
        <span className="hidden font-mono-data text-[10px] text-ink-faint sm:inline">
          Ctrl/⌘ + Enter sends · Esc cancels
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onCancel} disabled={submitting}>
            <X className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            Cancel
          </Button>
          <Button size="sm" onClick={submit} disabled={!canSubmit}>
            {submitting ? (
              <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Send className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            )}
            {submitting ? "Sending edit…" : "Send edit"}
          </Button>
        </div>
      </footer>
    </section>
  );
}
