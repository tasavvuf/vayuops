"""Runtime service around the compiled agent graph."""

from __future__ import annotations

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.types import Command, StateSnapshot

from app.agent.graph import (
    AgentDeps,
    RiskScorer,
    SopSearchService,
    build_graph,
    initial_state,
)
from app.agent.schemas import AgentRunRequest, ApprovalResumeRequest
from app.agent.tracing import TraceEmitter
from app.config import Settings
from app.llm.client import LLMClient
from app.store import Store

logger = logging.getLogger(__name__)

RunStatus = Literal[
    "running",
    "awaiting_approval",
    "approved",
    "edited",
    "rejected",
    "completed",
    "failed",
]

_STATUS_BY_DISPOSITION: dict[str, RunStatus] = {
    "auto_completed": "completed",
    "approved": "approved",
    "edited": "edited",
    "rejected": "rejected",
}


class ThreadNotFoundError(LookupError):
    """Raised when a thread id has no checkpointed state."""

    def __init__(self, thread_id: str) -> None:
        super().__init__(f"unknown thread: {thread_id}")
        self.thread_id = thread_id


class ThreadAlreadyExistsError(RuntimeError):
    """Raised when a caller tries to start a run on an existing thread id."""

    def __init__(self, thread_id: str) -> None:
        super().__init__(f"thread already exists: {thread_id}")
        self.thread_id = thread_id


class ThreadNotAwaitingApprovalError(RuntimeError):
    """Raised when resume is called for a thread with no pending interrupt."""

    def __init__(self, thread_id: str) -> None:
        super().__init__(f"thread is not awaiting approval: {thread_id}")
        self.thread_id = thread_id


def status_for_disposition(disposition: str | None) -> RunStatus:
    if disposition is None:
        raise ValueError("agent run finished without a disposition")
    try:
        return _STATUS_BY_DISPOSITION[disposition]
    except KeyError as exc:
        raise ValueError(f"unknown agent disposition: {disposition}") from exc


def error_message(exc: BaseException, limit: int = 500) -> str:
    text = f"{type(exc).__name__}: {exc}".replace("\n", " ").strip()
    return text if len(text) <= limit else text[:limit] + "..."


def _pending_interrupt_payload(snapshot: StateSnapshot) -> dict[str, Any] | None:
    for item in snapshot.interrupts or ():
        payload = getattr(item, "value", None)
        if isinstance(payload, Mapping):
            return dict(payload)
    return None


@dataclass
class RunOutcome:
    run_id: str
    thread_id: str
    status: RunStatus
    kind: Literal["interrupted", "completed", "failed"]
    interrupt: dict[str, Any] | None = None
    final_payload: dict[str, Any] | None = None
    error: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "thread_id": self.thread_id,
            "status": self.status,
            "kind": self.kind,
            "interrupt": self.interrupt,
            "final_payload": self.final_payload,
            "error": self.error,
        }


class AgentService:
    """Orchestrates graph invocations against a shared checkpointer."""

    def __init__(
        self,
        *,
        store: Store,
        settings: Settings,
        rag: SopSearchService,
        llm: LLMClient,
        predictor: RiskScorer | None,
        checkpointer: BaseCheckpointSaver,
    ) -> None:
        self.store = store
        self.settings = settings
        self.checkpointer = checkpointer
        self.deps = AgentDeps(
            store=store,
            settings=settings,
            rag=rag,
            llm=llm,
            predictor=predictor,
        )
        self.graph = build_graph(self.deps, checkpointer=checkpointer)

    @staticmethod
    def _config(thread_id: str, emitter: TraceEmitter | None = None) -> dict[str, Any]:
        configurable: dict[str, Any] = {"thread_id": thread_id}
        if emitter is not None:
            configurable["emitter"] = emitter
        return {"configurable": configurable}

    async def _snapshot(self, thread_id: str) -> StateSnapshot:
        return await self.graph.aget_state(self._config(thread_id))

    async def ensure_thread_available(self, thread_id: str) -> None:
        snapshot = await self._snapshot(thread_id)
        if snapshot.values:
            raise ThreadAlreadyExistsError(thread_id)

    async def validate_resumable(self, thread_id: str) -> str:
        """Return the run id when the thread has a pending approval interrupt."""

        snapshot = await self._snapshot(thread_id)
        if not snapshot.values:
            raise ThreadNotFoundError(thread_id)
        if _pending_interrupt_payload(snapshot) is None:
            raise ThreadNotAwaitingApprovalError(thread_id)
        return str(snapshot.values.get("run_id") or thread_id)

    async def start_run(self, request: AgentRunRequest, emitter: TraceEmitter) -> RunOutcome:
        try:
            await self.ensure_thread_available(request.thread_id)
            result = await self.graph.ainvoke(
                initial_state(request),
                self._config(request.thread_id, emitter),
            )
        except ThreadAlreadyExistsError:
            raise
        except Exception as exc:
            logger.exception("agent run %s failed", request.run_id)
            message = error_message(exc)
            emitter.emit("error", message=message, stage="run")
            return RunOutcome(
                run_id=request.run_id,
                thread_id=request.thread_id,
                status="failed",
                kind="failed",
                error=message,
            )
        return self._outcome_from_result(request.run_id, request.thread_id, result, emitter)

    async def resume_run(
        self,
        thread_id: str,
        resume: ApprovalResumeRequest,
        emitter: TraceEmitter,
        *,
        run_id: str | None = None,
    ) -> RunOutcome:
        snapshot = await self._snapshot(thread_id)
        if not snapshot.values:
            raise ThreadNotFoundError(thread_id)
        if _pending_interrupt_payload(snapshot) is None:
            raise ThreadNotAwaitingApprovalError(thread_id)
        resolved_run_id = str(run_id or snapshot.values.get("run_id") or thread_id)
        command = Command(resume=resume.model_dump(mode="json", exclude_none=True))
        try:
            result = await self.graph.ainvoke(
                command,
                self._config(thread_id, emitter),
            )
        except Exception as exc:
            logger.exception("agent resume failed for thread %s", thread_id)
            message = error_message(exc)
            emitter.emit("error", message=message, stage="resume")
            return RunOutcome(
                run_id=resolved_run_id,
                thread_id=thread_id,
                status="failed",
                kind="failed",
                error=message,
            )
        return self._outcome_from_result(resolved_run_id, thread_id, result, emitter)

    async def get_run(self, thread_id: str) -> dict[str, Any]:
        snapshot = await self._snapshot(thread_id)
        values = snapshot.values or {}
        if not values:
            raise ThreadNotFoundError(thread_id)
        interrupt = _pending_interrupt_payload(snapshot)
        final_payload = values.get("final_payload")
        if interrupt is not None:
            status: RunStatus = "awaiting_approval"
        elif final_payload is not None:
            status = status_for_disposition(final_payload.get("disposition"))
        elif snapshot.next:
            status = "running"
        else:
            status = "failed"
        return {
            "thread_id": thread_id,
            "run_id": values.get("run_id"),
            "status": status,
            "site_id": values.get("site_id"),
            "pending_nodes": list(snapshot.next or ()),
            "interrupt": interrupt,
            "final_payload": final_payload,
            "trace_events": values.get("trace_events") or [],
        }

    def _outcome_from_result(
        self,
        run_id: str,
        thread_id: str,
        result: Mapping[str, Any],
        emitter: TraceEmitter,
    ) -> RunOutcome:
        interrupts = result.get("__interrupt__") or ()
        if interrupts:
            first = interrupts[0]
            payload = getattr(first, "value", first)
            interrupt_payload = dict(payload) if isinstance(payload, Mapping) else None
            return RunOutcome(
                run_id=run_id,
                thread_id=thread_id,
                status="awaiting_approval",
                kind="interrupted",
                interrupt=interrupt_payload,
            )
        try:
            status = status_for_disposition(result.get("disposition"))
        except ValueError as exc:
            message = error_message(exc)
            emitter.emit("error", message=message, stage="finalize")
            logger.error("agent run %s finished without a disposition", run_id)
            return RunOutcome(
                run_id=run_id,
                thread_id=thread_id,
                status="failed",
                kind="failed",
                error=message,
            )
        final_payload = result.get("final_payload")
        return RunOutcome(
            run_id=run_id,
            thread_id=thread_id,
            status=status,
            kind="completed",
            final_payload=dict(final_payload) if isinstance(final_payload, Mapping) else None,
        )
