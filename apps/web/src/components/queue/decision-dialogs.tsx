"use client";

import { useId, useState } from "react";
import { AlertTriangle, Loader2, Send, ShieldAlert, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { mutatingActions } from "@/lib/decisions";
import { ACTION_LABELS } from "@/lib/schemas";
import type {
  AgentInterruptPayload,
  AgentRun,
  FeedbackReasonTag,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { NotesField, ReasonTagPicker } from "./decision-meta";

export interface ApproveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  run: AgentRun;
  interrupt: AgentInterruptPayload;
  siteName: string;
  submitting: boolean;
  onSubmit: (reasonTag: FeedbackReasonTag, notes: string) => void;
}

function ApproveBody({
  run,
  interrupt,
  siteName,
  submitting,
  onCancel,
  onSubmit,
}: {
  run: AgentRun;
  interrupt: AgentInterruptPayload;
  siteName: string;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (reasonTag: FeedbackReasonTag, notes: string) => void;
}) {
  const sliderId = useId();
  const [reasonTag, setReasonTag] = useState<FeedbackReasonTag>("good");
  const [notes, setNotes] = useState("");
  const [progress, setProgress] = useState(0);
  const armed = progress >= 100;
  const toDispatch = mutatingActions(interrupt.proposed_actions);
  const readOnly = interrupt.proposed_actions.length - toDispatch.length;

  return (
    <>
      <DialogHeader className="border-b border-hairline px-5 py-4">
        <DialogTitle className="flex items-center gap-2 text-[16px]">
          <Send className="size-4 text-warning" strokeWidth={1.5} aria-hidden="true" />
          Approve and dispatch
        </DialogTitle>
        <DialogDescription className="text-[12px] leading-relaxed text-ink-muted">
          {siteName} · run <span className="font-mono-data">{run.id.slice(0, 8)}</span>. Approving
          lets the gateway sign and send the mutating actions below. This cannot be undone from
          the console.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4 px-5 py-4">
        {toDispatch.length > 0 ? (
          <div>
            <p className="label-caps mb-1.5">
              {toDispatch.length} webhook {toDispatch.length === 1 ? "request" : "requests"} will
              be sent
            </p>
            <ul className="divide-y divide-hairline rounded-[2px] border border-hairline bg-surface-sunken">
              {toDispatch.map((action) => (
                <li key={action.action_index} className="px-2.5 py-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-data text-[10px] text-ink-faint">
                      #{action.action_index}
                    </span>
                    <span className="text-[13px] font-medium text-ink">
                      {ACTION_LABELS[action.action_type]}
                    </span>
                    <Badge variant="warning" className="ml-auto">
                      mutating
                    </Badge>
                  </div>
                  <p className="mt-1 text-[12px] leading-snug text-ink-muted">{action.reason}</p>
                </li>
              ))}
            </ul>
            {readOnly > 0 ? (
              <p className="mt-1.5 text-[11px] text-ink-faint">
                {readOnly} read-only {readOnly === 1 ? "action is" : "actions are"} recorded in the
                run but never dispatched.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="rounded-[2px] border border-hairline bg-surface-sunken px-3 py-2.5 text-[12px] leading-relaxed text-ink-muted">
            This draft has no mutating actions. Approving closes the run without sending any
            webhook.
          </p>
        )}

        {interrupt.insufficient_sop_evidence ? (
          <p className="flex items-start gap-2 rounded-[2px] border border-warning/40 bg-warning/[0.06] px-2.5 py-2 text-[12px] leading-relaxed text-warning">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            The retrieval step flagged SOP evidence as insufficient for this draft.
          </p>
        ) : null}

        <ReasonTagPicker value={reasonTag} onChange={setReasonTag} disabled={submitting} />
        <NotesField value={notes} onChange={setNotes} disabled={submitting} />

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor={sliderId} className="label-caps">
              Deliberate confirm
            </label>
            <span
              className={cn(
                "font-mono-data text-[11px] tracking-[0.04em] uppercase",
                armed ? "text-nominal" : "text-ink-muted",
              )}
            >
              {armed ? "Armed" : "Slide to the end"}
            </span>
          </div>
          <input
            id={sliderId}
            type="range"
            min={0}
            max={100}
            step={1}
            value={progress}
            disabled={submitting}
            onChange={(event) => setProgress(Number(event.target.value))}
            aria-valuetext={armed ? "Armed, ready to confirm" : `${progress} percent`}
            className="h-11 w-full cursor-pointer accent-[var(--warning)] disabled:cursor-not-allowed disabled:opacity-60"
          />
          <p className="text-[11px] leading-snug text-ink-faint">
            Drag the slider {toDispatch.length > 0 ? "or focus it and press End" : "or press End"}
            to arm the confirm button. Closing this dialog cancels the approval.
          </p>
        </div>
      </div>

      <DialogFooter className="-mx-0 -mb-0 rounded-b-[4px] px-5 py-3">
        <Button variant="outline" size="sm" onClick={onCancel} disabled={submitting}>
          <X className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => onSubmit(reasonTag, notes)}
          disabled={!armed || submitting}
        >
          {submitting ? (
            <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <Send className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          )}
          {submitting ? "Dispatching…" : "Approve and dispatch"}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ApproveDialog({
  open,
  onOpenChange,
  run,
  interrupt,
  siteName,
  submitting,
  onSubmit,
}: ApproveDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[92dvh] gap-0 overflow-y-auto p-0 sm:max-w-lg"
      >
        <ApproveBody
          key={run.id}
          run={run}
          interrupt={interrupt}
          siteName={siteName}
          submitting={submitting}
          onCancel={() => onOpenChange(false)}
          onSubmit={onSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}

export interface RejectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  run: AgentRun;
  interrupt: AgentInterruptPayload;
  siteName: string;
  submitting: boolean;
  onSubmit: (reasonTag: FeedbackReasonTag, notes: string) => void;
}

function RejectBody({
  run,
  interrupt,
  siteName,
  submitting,
  onCancel,
  onSubmit,
}: {
  run: AgentRun;
  interrupt: AgentInterruptPayload;
  siteName: string;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (reasonTag: FeedbackReasonTag, notes: string) => void;
}) {
  const [reasonTag, setReasonTag] = useState<FeedbackReasonTag | null>(null);
  const [notes, setNotes] = useState("");
  const withheld = interrupt.proposed_actions.length;

  return (
    <>
      <DialogHeader className="border-b border-hairline px-5 py-4">
        <DialogTitle className="flex items-center gap-2 text-[16px]">
          <ShieldAlert className="size-4 text-critical-ink" strokeWidth={1.5} aria-hidden="true" />
          Reject draft
        </DialogTitle>
        <DialogDescription className="text-[12px] leading-relaxed text-ink-muted">
          {siteName} · run <span className="font-mono-data">{run.id.slice(0, 8)}</span>. Rejecting
          withholds {withheld} {withheld === 1 ? "action" : "actions"} and sends no webhook.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4 px-5 py-4">
        <ReasonTagPicker
          value={reasonTag}
          onChange={setReasonTag}
          disabled={submitting}
          legend="Reason tag (required)"
        />
        <NotesField
          value={notes}
          onChange={setNotes}
          disabled={submitting}
          placeholder="What went wrong with this draft?"
        />
      </div>

      <DialogFooter className="-mx-0 -mb-0 rounded-b-[4px] px-5 py-3">
        <Button variant="outline" size="sm" onClick={onCancel} disabled={submitting}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          size="sm"
          disabled={!reasonTag || submitting}
          onClick={() => {
            if (reasonTag) onSubmit(reasonTag, notes);
          }}
        >
          {submitting ? (
            <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <ShieldAlert className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          )}
          {submitting ? "Rejecting…" : "Reject draft"}
        </Button>
      </DialogFooter>
    </>
  );
}

export function RejectDialog({
  open,
  onOpenChange,
  run,
  interrupt,
  siteName,
  submitting,
  onSubmit,
}: RejectDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[92dvh] gap-0 overflow-y-auto p-0 sm:max-w-lg"
      >
        <RejectBody
          key={run.id}
          run={run}
          interrupt={interrupt}
          siteName={siteName}
          submitting={submitting}
          onCancel={() => onOpenChange(false)}
          onSubmit={onSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}
