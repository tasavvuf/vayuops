"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Group, Panel, Separator } from "react-resizable-panels";
import { RUNS_CHANGED_EVENT } from "@/components/app-shell";
import { roleAtLeast, useAuth } from "@/components/auth-provider";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useNowSeconds } from "@/hooks/use-now";
import { ApiError, errorMessage, isAbortError } from "@/lib/api";
import { buildDecisionRequest } from "@/lib/decisions";
import { gateway } from "@/lib/gateway";
import { parseFrameJson, readSseFrames } from "@/lib/sse";
import { describeTraceEvent } from "@/lib/trace";
import type {
  AgentDoneFrame,
  AgentRun,
  AgentRunListItem,
  AgentTraceEvent,
  ApprovalDecisionRequest,
  EditedPlanPayload,
  FeedbackDecision,
  FeedbackReasonTag,
  MockReceiverEvent,
  Site,
  WebhookDeliveryResult,
} from "@/lib/types";
import { ApproveDialog, RejectDialog } from "./decision-dialogs";
import { QueueList, type QueueMode } from "./queue-list";
import { QueueReview, type DecisionProgress } from "./review-pane";

const LIST_POLL_MS = 10_000;
const RECONCILE_INTERVAL_MS = 1_500;
const RECONCILE_ACK_MS = 6_000;
const RECONCILE_MAX_MS = 120_000;
const RECONCILE_MAX_FAILURES = 5;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
}

function siteNameFor(run: AgentRun | AgentRunListItem, siteNames: ReadonlyMap<string, string>): string {
  const embedded = "pending_interrupt" in run ? run.pending_interrupt?.site_name : null;
  if (embedded) return embedded;
  if (run.site_id) return siteNames.get(run.site_id) ?? `Site ${run.site_id.slice(0, 8)}`;
  return "Unassigned site";
}

/** Keyboard-first human-in-the-loop approval queue. */
export function QueueView() {
  const searchParams = useSearchParams();
  const initialRunParam = searchParams.get("run");
  const { user } = useAuth();
  const canOperate = roleAtLeast(user, "operator");
  const isWide = useMediaQuery("(min-width: 1024px)");
  const isMedium = useMediaQuery("(min-width: 768px)");
  const now = useNowSeconds();

  const [mode, setMode] = useState<QueueMode>("awaiting");
  const [awaiting, setAwaiting] = useState<AgentRunListItem[]>([]);
  const [history, setHistory] = useState<AgentRunListItem[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [awaitingLoading, setAwaitingLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [sites, setSites] = useState<Site[]>([]);

  const [selectedId, setSelectedId] = useState<string | null>(initialRunParam);
  const [run, setRun] = useState<AgentRun | null>(null);
  const [runLoading, setRunLoading] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [approveOpen, setApproveOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [citationsOpen, setCitationsOpen] = useState(false);

  const [deciding, setDeciding] = useState<DecisionProgress | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const [deliveries, setDeliveries] = useState<WebhookDeliveryResult[]>([]);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [deliveriesLoading, setDeliveriesLoading] = useState(false);
  const [mockEvents, setMockEvents] = useState<MockReceiverEvent[]>([]);
  const [mockError, setMockError] = useState<string | null>(null);

  const selectedIdRef = useRef<string | null>(initialRunParam);
  const decidingRef = useRef<DecisionProgress | null>(null);
  const runRequestRef = useRef(0);
  const decisionAbortRef = useRef<AbortController | null>(null);
  const reconcileAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    decidingRef.current = deciding;
  }, [deciding]);

  // -- Data loading ---------------------------------------------------------

  const loadMockEvents = useCallback(async () => {
    try {
      const res = await gateway.listMockEvents(50);
      setMockEvents(res.events);
      setMockError(null);
    } catch (error) {
      setMockError(errorMessage(error));
    }
  }, []);

  const loadSites = useCallback(async () => {
    try {
      setSites(await gateway.listSites());
    } catch {
      // Site names fall back to embedded draft names or short site ids.
    }
  }, []);

  const loadAwaiting = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent ?? false;
    if (!silent) setAwaitingLoading(true);
    try {
      const res = await gateway.listRuns({ status: "awaiting_approval", limit: 100 });
      setAwaiting(res.runs);
      if (!silent) setListError(null);
      if (!selectedIdRef.current && res.runs.length > 0) {
        selectedIdRef.current = res.runs[0].id;
        setSelectedId(res.runs[0].id);
      }
    } catch (error) {
      if (!silent) setListError(errorMessage(error));
    } finally {
      if (!silent) setAwaitingLoading(false);
    }
  }, []);

  const loadHistory = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent ?? false;
    if (!silent) setHistoryLoading(true);
    try {
      const res = await gateway.listRuns({ limit: 50 });
      setHistory(res.runs.filter((item) => item.status !== "awaiting_approval"));
      setHistoryLoaded(true);
      if (!silent) setListError(null);
    } catch (error) {
      if (!silent) setListError(errorMessage(error));
    } finally {
      if (!silent) setHistoryLoading(false);
    }
  }, []);

  const loadRun = useCallback(async (id: string) => {
    const requestId = ++runRequestRef.current;
    setRunLoading(true);
    setRunError(null);
    setDecisionError(null);
    setDeliveriesError(null);
    setEditing(false);
    setApproveOpen(false);
    setRejectOpen(false);
    setCitationsOpen(false);
    try {
      const full = await gateway.getRun(id);
      if (runRequestRef.current !== requestId) return;
      setRun(full);
      setRunLoading(false);
      setDeliveriesLoading(true);
      try {
        const res = await gateway.listRunDeliveries(id);
        if (runRequestRef.current !== requestId) return;
        setDeliveries(res.deliveries);
        setDeliveriesError(null);
        if (res.deliveries.length > 0) void loadMockEvents();
      } catch (error) {
        if (runRequestRef.current !== requestId) return;
        setDeliveries([]);
        setDeliveriesError(errorMessage(error));
      } finally {
        if (runRequestRef.current === requestId) setDeliveriesLoading(false);
      }
    } catch (error) {
      if (runRequestRef.current !== requestId) return;
      setRun((prev) => (prev && prev.id === id ? prev : null));
      setRunLoading(false);
      setDeliveriesLoading(false);
      setRunError(errorMessage(error));
    }
  }, [loadMockEvents]);

  const finalizeDecision = useCallback(
    async (runId: string, done: AgentDoneFrame | null) => {
      let full: AgentRun | null = null;
      try {
        full = await gateway.getRun(runId);
      } catch {
        // Keep the done frame's status when the follow-up read fails.
      }
      let nextDeliveries: WebhookDeliveryResult[] | null = null;
      try {
        nextDeliveries = (await gateway.listRunDeliveries(runId)).deliveries;
      } catch {
        // Fall back to the deliveries carried on the done frame.
      }
      const finalDeliveries = nextDeliveries ?? done?.deliveries ?? [];

      if (selectedIdRef.current === runId) {
        if (full) {
          setRun(full);
          setRunError(null);
        } else if (done) {
          setRun((prev) =>
            prev && prev.id === runId
              ? {
                  ...prev,
                  status: done.status,
                  final_payload: done.final_payload ?? prev.final_payload,
                  error: done.error ?? prev.error,
                }
              : prev,
          );
        }
        setDeliveries(finalDeliveries);
        setDeliveriesError(null);
        setDeliveriesLoading(false);
        setEditing(false);
      }
      setDeciding(null);

      const status = full?.status ?? done?.status ?? null;
      const failure = full?.error ?? done?.error ?? null;
      if (status === "failed") {
        setDecisionError(failure ?? "The run failed after the decision was applied.");
        toast.error("Run failed after decision", { description: failure ?? undefined });
      } else {
        const sent = finalDeliveries.filter((item) => item.status === "delivered").length;
        const failed = finalDeliveries.filter((item) => item.status === "failed").length;
        const title =
          status === "approved"
            ? "Draft approved"
            : status === "edited"
              ? "Edited plan applied"
              : status === "rejected"
                ? "Draft rejected"
                : status === "completed"
                  ? "Run completed"
                  : "Run updated";
        const description =
          status === "rejected"
            ? "All actions were withheld; no webhook was sent."
            : finalDeliveries.length === 0
              ? "No webhook deliveries were recorded."
              : `${sent} delivered${failed > 0 ? `, ${failed} failed` : ""} · ${finalDeliveries.length} total`;
        if (failed > 0) toast.warning(title, { description });
        else toast.success(title, { description });
      }

      void loadAwaiting({ silent: true });
      void loadHistory({ silent: true });
      if (finalDeliveries.length > 0) void loadMockEvents();
      window.dispatchEvent(new Event(RUNS_CHANGED_EVENT));
    },
    [loadAwaiting, loadHistory, loadMockEvents],
  );

  const reconcileDecision = useCallback(
    (runId: string, startedAt: number) => {
      reconcileAbortRef.current?.abort();
      const controller = new AbortController();
      reconcileAbortRef.current = controller;
      let failures = 0;
      let inFlight = false;

      const settle = (snapshot: AgentRun) => {
        controller.abort();
        void finalizeDecision(runId, {
          run_id: snapshot.id,
          thread_id: snapshot.thread_id,
          status: snapshot.status,
          kind:
            snapshot.status === "failed"
              ? "failed"
              : snapshot.status === "completed"
                ? "completed"
                : "interrupted",
          interrupt: snapshot.pending_interrupt ?? null,
          final_payload: snapshot.final_payload ?? null,
          error: snapshot.error ?? null,
          deliveries: [],
        });
      };

      const poll = async () => {
        if (controller.signal.aborted || inFlight) return;
        if (document.visibilityState !== "visible") return;
        inFlight = true;
        try {
          const snapshot = await gateway.getRun(runId, controller.signal);
          if (controller.signal.aborted) return;
          failures = 0;
          if (
            snapshot.status === "approved" ||
            snapshot.status === "edited" ||
            snapshot.status === "rejected" ||
            snapshot.status === "completed" ||
            snapshot.status === "failed"
          ) {
            settle(snapshot);
            return;
          }
          const elapsed = Date.now() - startedAt;
          if (snapshot.status === "awaiting_approval" && elapsed > RECONCILE_ACK_MS) {
            controller.abort();
            if (selectedIdRef.current === runId) {
              setRun(snapshot);
              setDeciding(null);
              setDecisionError(
                "The gateway never acknowledged the decision. The run is still awaiting approval; review it before trying again.",
              );
            }
            return;
          }
          if (elapsed > RECONCILE_MAX_MS) {
            controller.abort();
            if (selectedIdRef.current === runId) {
              setRun(snapshot);
              setDeciding(null);
              setDecisionError(
                "Timed out waiting for the run to settle. Reload the run to check its status.",
              );
            }
          }
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) return;
          failures += 1;
          if (failures >= RECONCILE_MAX_FAILURES) {
            controller.abort();
            if (selectedIdRef.current === runId) {
              setDeciding(null);
              setDecisionError(
                `Lost contact with the gateway while checking run ${runId}: ${errorMessage(error)}`,
              );
            }
          }
        } finally {
          inFlight = false;
        }
      };

      void poll();
      const interval = window.setInterval(() => void poll(), RECONCILE_INTERVAL_MS);
      controller.signal.addEventListener("abort", () => window.clearInterval(interval), {
        once: true,
      });
    },
    [finalizeDecision],
  );

  const submitDecision = useCallback(
    async (decision: FeedbackDecision, body: ApprovalDecisionRequest) => {
      if (!selectedId || decidingRef.current) return;
      if (!canOperate) {
        setDecisionError("Operator role is required to decide runs.");
        return;
      }
      const runId = selectedId;
      const startedAt = Date.now();
      reconcileAbortRef.current?.abort();
      setDecisionError(null);
      setApproveOpen(false);
      setRejectOpen(false);
      setCitationsOpen(false);
      setDeciding({ decision, stream: "streaming", latest: null, startedAt });

      const controller = new AbortController();
      decisionAbortRef.current = controller;
      let done: AgentDoneFrame | null = null;
      try {
        const response = await gateway.streamDecision(runId, body, controller.signal);
        if (controller.signal.aborted) return;
        if (!response.body) throw new Error("Gateway returned no response stream.");
        for await (const frame of readSseFrames(response.body, controller.signal)) {
          if (frame.event === "trace") {
            const event = parseFrameJson<AgentTraceEvent>(frame);
            if (!event || event.run_id !== runId) continue;
            const view = describeTraceEvent(event);
            setDeciding((prev) =>
              prev
                ? { ...prev, stream: "streaming", latest: `${view.typeLabel}: ${view.title}` }
                : prev,
            );
          } else if (frame.event === "done") {
            const parsed = parseFrameJson<AgentDoneFrame>(frame);
            if (parsed) done = parsed;
          }
        }
        if (controller.signal.aborted) return;
        const finalFrame: AgentDoneFrame | null = done;
        if (finalFrame) {
          await finalizeDecision(runId, finalFrame);
        } else {
          setDeciding((prev) =>
            prev ? { ...prev, stream: "reconnecting", latest: null } : prev,
          );
          reconcileDecision(runId, startedAt);
        }
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) return;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
          const message = error.message;
          setDeciding(null);
          setDecisionError(message);
          if (error.status === 409 || error.status === 404) {
            if (selectedIdRef.current === runId) {
              void loadRun(runId).then(() => {
                if (selectedIdRef.current === runId && decisionAbortRef.current === null) {
                  setDecisionError(message);
                }
              });
            }
          }
          void loadAwaiting({ silent: true });
          return;
        }
        setDeciding((prev) => (prev ? { ...prev, stream: "reconnecting", latest: null } : prev));
        reconcileDecision(runId, startedAt);
      } finally {
        if (decisionAbortRef.current === controller) decisionAbortRef.current = null;
      }
    },
    [canOperate, finalizeDecision, loadAwaiting, loadRun, reconcileDecision, selectedId],
  );

  // -- Effects --------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      void loadAwaiting();
      void loadSites();
      void loadHistory({ silent: true });
    });
    return () => {
      cancelled = true;
    };
  }, [loadAwaiting, loadHistory, loadSites]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      void loadRun(selectedId);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId, loadRun]);

  useEffect(() => {
    if (!selectedId || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("run") === selectedId) return;
    url.searchParams.set("run", selectedId);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [selectedId]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      void loadAwaiting({ silent: true });
    };
    const interval = window.setInterval(refresh, LIST_POLL_MS);
    window.addEventListener(RUNS_CHANGED_EVENT, refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener(RUNS_CHANGED_EVENT, refresh);
    };
  }, [loadAwaiting]);

  useEffect(() => {
    return () => {
      decisionAbortRef.current?.abort();
      reconcileAbortRef.current?.abort();
    };
  }, []);

  // -- Handlers -------------------------------------------------------------

  const handleSelect = useCallback((id: string) => {
    if (decidingRef.current) return;
    if (id === selectedIdRef.current) return;
    selectedIdRef.current = id;
    runRequestRef.current += 1;
    setRun(null);
    setRunError(null);
    setRunLoading(true);
    setDeliveries([]);
    setDeliveriesError(null);
    setEditing(false);
    setDecisionError(null);
    setSelectedId(id);
  }, []);

  const handleModeChange = useCallback(
    (next: QueueMode) => {
      setMode(next);
      setListError(null);
      if (next === "history") void loadHistory();
    },
    [loadHistory],
  );

  const handleRetryList = useCallback(() => {
    if (mode === "awaiting") void loadAwaiting();
    else void loadHistory();
  }, [loadAwaiting, loadHistory, mode]);

  const handleReloadRun = useCallback(() => {
    if (selectedId) void loadRun(selectedId);
  }, [loadRun, selectedId]);

  const handleApproveSubmit = useCallback(
    (reasonTag: FeedbackReasonTag, notes: string) => {
      void submitDecision(
        "approve",
        buildDecisionRequest({ decision: "approve", reasonTag, notes }),
      );
    },
    [submitDecision],
  );

  const handleRejectSubmit = useCallback(
    (reasonTag: FeedbackReasonTag, notes: string) => {
      void submitDecision(
        "reject",
        buildDecisionRequest({ decision: "reject", reasonTag, notes }),
      );
    },
    [submitDecision],
  );

  const handleEditSubmit = useCallback(
    (reasonTag: FeedbackReasonTag, notes: string, payload: EditedPlanPayload) => {
      void submitDecision(
        "edit",
        buildDecisionRequest({ decision: "edit", reasonTag, notes, edited: payload }),
      );
    },
    [submitDecision],
  );

  const openApprove = useCallback(() => {
    if (!canOperate || decidingRef.current) return;
    setApproveOpen(true);
  }, [canOperate]);

  const openReject = useCallback(() => {
    if (!canOperate || decidingRef.current) return;
    setRejectOpen(true);
  }, [canOperate]);

  const startEdit = useCallback(() => {
    if (!canOperate || decidingRef.current) return;
    setEditing(true);
  }, [canOperate]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (approveOpen || rejectOpen || citationsOpen) return;
      if (editing || deciding) return;
      if (isTypingTarget(event.target)) return;

      const key = event.key.toLowerCase();
      const list = mode === "awaiting" ? awaiting : history;
      if (key === "j" || key === "k") {
        if (list.length === 0) return;
        event.preventDefault();
        const index = list.findIndex((item) => item.id === selectedIdRef.current);
        let next: number;
        if (index < 0) next = key === "j" ? 0 : list.length - 1;
        else next = key === "j" ? (index + 1) % list.length : (index - 1 + list.length) % list.length;
        handleSelect(list[next].id);
        return;
      }

      if (!run || run.status !== "awaiting_approval" || !run.pending_interrupt) return;
      if (!canOperate) return;
      if (key === "a") {
        event.preventDefault();
        setApproveOpen(true);
      } else if (key === "e") {
        event.preventDefault();
        setEditing(true);
      } else if (key === "r") {
        event.preventDefault();
        setRejectOpen(true);
      } else if (event.key === "Enter") {
        const target = event.target;
        const onBody = target === document.body;
        const onList =
          target instanceof HTMLElement && target.getAttribute("role") === "listbox";
        if (onBody || onList) {
          event.preventDefault();
          setApproveOpen(true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    approveOpen,
    awaiting,
    canOperate,
    citationsOpen,
    deciding,
    editing,
    handleSelect,
    history,
    mode,
    rejectOpen,
    run,
  ]);

  // -- Derived --------------------------------------------------------------

  const siteNames = useMemo(() => new Map(sites.map((site) => [site.id, site.name])), [sites]);

  const currentSiteName = useMemo(() => {
    if (!run) return "";
    const embedded = run.pending_interrupt?.site_name ?? run.final_payload?.site_name;
    if (embedded) return embedded;
    if (run.site_id) return siteNames.get(run.site_id) ?? `Site ${run.site_id.slice(0, 8)}`;
    return "Unassigned site";
  }, [run, siteNames]);

  const nextAwaiting = useMemo(() => {
    if (!run || run.status === "awaiting_approval") return null;
    const candidate = awaiting.find((item) => item.id !== run.id) ?? null;
    if (!candidate) return null;
    return {
      id: candidate.id,
      siteName: siteNameFor(candidate, siteNames),
    };
  }, [awaiting, run, siteNames]);

  const listPane = (
    <QueueList
      mode={mode}
      onModeChange={handleModeChange}
      awaiting={awaiting}
      history={history}
      selectedId={selectedId}
      onSelect={handleSelect}
      siteNames={siteNames}
      loading={mode === "awaiting" ? awaitingLoading : historyLoading && !historyLoaded}
      error={listError}
      onRetry={handleRetryList}
      now={now}
    />
  );

  const reviewPane = (
    <QueueReview
      run={run}
      siteName={currentSiteName}
      loading={runLoading}
      error={runError}
      onRetry={handleReloadRun}
      now={now}
      canOperate={canOperate}
      editing={editing}
      onStartEdit={startEdit}
      onCancelEdit={() => setEditing(false)}
      onSubmitEdit={handleEditSubmit}
      onOpenApprove={openApprove}
      onOpenReject={openReject}
      deciding={deciding}
      decisionError={decisionError}
      onReload={handleReloadRun}
      deliveries={deliveries}
      deliveriesError={deliveriesError}
      deliveriesLoading={deliveriesLoading}
      mockEvents={mockEvents}
      mockError={mockError}
      citationsOpen={citationsOpen}
      onCitationsOpenChange={setCitationsOpen}
      nextAwaiting={nextAwaiting}
      onSelectRun={handleSelect}
    />
  );

  const activeInterrupt = run?.status === "awaiting_approval" ? run.pending_interrupt : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {isWide ? (
        <Group orientation="horizontal" className="min-h-0 flex-1">
          <Panel id="queue-list-panel" defaultSize={352} minSize={272} maxSize={460} className="min-h-0">
            {listPane}
          </Panel>
          <Separator
            aria-label="Resize queue list"
            className="group relative flex w-1.5 shrink-0 justify-center bg-surface focus-visible:outline-none"
          >
            <span
              aria-hidden="true"
              className="block w-px bg-hairline transition-colors duration-120 group-hover:bg-warning/70 group-focus-visible:bg-warning group-data-[separator=active]:bg-warning"
            />
          </Separator>
          <Panel
            id="queue-review-panel"
            minSize="40%"
            className="min-h-0 border-l border-hairline bg-surface"
          >
            {reviewPane}
          </Panel>
        </Group>
      ) : isMedium ? (
        <div className="flex min-h-0 flex-1">
          <div className="min-h-0 w-[300px] shrink-0 border-r border-hairline">{listPane}</div>
          <div className="min-h-0 min-w-0 flex-1">{reviewPane}</div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="h-[38dvh] max-h-[360px] min-h-[220px] shrink-0 border-b border-hairline">
            {listPane}
          </div>
          <div className="min-h-0 flex-1">{reviewPane}</div>
        </div>
      )}

      {run && activeInterrupt ? (
        <>
          <ApproveDialog
            open={approveOpen}
            onOpenChange={setApproveOpen}
            run={run}
            interrupt={activeInterrupt}
            siteName={currentSiteName}
            submitting={deciding !== null}
            onSubmit={handleApproveSubmit}
          />
          <RejectDialog
            open={rejectOpen}
            onOpenChange={setRejectOpen}
            run={run}
            interrupt={activeInterrupt}
            siteName={currentSiteName}
            submitting={deciding !== null}
            onSubmit={handleRejectSubmit}
          />
        </>
      ) : null}
    </div>
  );
}
