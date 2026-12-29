"""FastAPI routes for starting, streaming, resuming, and inspecting agent runs.

Responses use Server-Sent Events. Each trace frame is ``event: trace`` with a
JSON data line; the final control frame is ``event: done`` carrying the run
status, interrupt payload (when paused), or final payload. Comment pings keep
proxies from timing out idle streams.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import ValidationError

from app.agent.schemas import AgentRunRequest, ApprovalResumeRequest
from app.agent.service import (
    AgentService,
    RunOutcome,
    ThreadAlreadyExistsError,
    ThreadNotAwaitingApprovalError,
    ThreadNotFoundError,
    error_message,
)
from app.agent.tracing import TraceEmitter
from app.store import Store

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/agent", tags=["agent"])

SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
}
HEARTBEAT_SECONDS = 15.0


def _service(request: Request) -> AgentService:
    service: AgentService | None = getattr(request.app.state, "agent_service", None)
    if service is None:
        raise HTTPException(status_code=503, detail="agent runtime is still starting")
    return service


def _sse_frame(event_name: str, payload: dict[str, Any]) -> str:
    return (
        f"event: {event_name}\n"
        f"data: {json.dumps(payload, separators=(',', ':'), ensure_ascii=False, default=str)}\n\n"
    )


def _stream_response(
    *,
    request: Request,
    runner: Callable[[TraceEmitter], Awaitable[RunOutcome]],
    run_id: str,
    thread_id: str,
    interrupt_already_sent: bool = False,
    heartbeat_seconds: float = HEARTBEAT_SECONDS,
) -> StreamingResponse:
    queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

    def on_event(event: dict[str, Any]) -> None:
        queue.put_nowait(("trace", event))

    emitter = TraceEmitter(
        run_id=run_id,
        thread_id=thread_id,
        on_event=on_event,
        interrupt_already_sent=interrupt_already_sent,
    )

    async def driver() -> None:
        try:
            outcome = await runner(emitter)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pragma: no cover - service captures run failures
            logger.exception("agent stream driver crashed for thread %s", thread_id)
            message = error_message(exc)
            emitter.emit("error", message=message, stage="stream")
            outcome = RunOutcome(
                run_id=run_id,
                thread_id=thread_id,
                status="failed",
                kind="failed",
                error=message,
            )
        queue.put_nowait(("done", outcome))
        queue.put_nowait(("stop", None))

    async def event_stream() -> AsyncIterator[str]:
        task = asyncio.create_task(driver())
        try:
            while True:
                try:
                    kind, payload = await asyncio.wait_for(queue.get(), timeout=heartbeat_seconds)
                except TimeoutError:
                    if await request.is_disconnected():
                        break
                    yield ": keep-alive\n\n"
                    continue
                if kind == "trace":
                    yield _sse_frame("trace", payload)
                elif kind == "done":
                    yield _sse_frame("done", payload.as_dict())
                else:
                    break
        finally:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task

    return StreamingResponse(event_stream(), media_type="text/event-stream", headers=SSE_HEADERS)


async def _start_stream(request: Request, payload: AgentRunRequest) -> StreamingResponse:
    service = _service(request)
    store: Store = request.app.state.store
    if store.get_site(payload.site_id) is None:
        raise HTTPException(status_code=404, detail=f"unknown site: {payload.site_id}")
    try:
        await service.ensure_thread_available(payload.thread_id)
    except ThreadAlreadyExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return _stream_response(
        request=request,
        runner=lambda emitter: service.start_run(payload, emitter),
        run_id=payload.run_id,
        thread_id=payload.thread_id,
    )


@router.post("/runs/stream")
async def stream_agent_run(request: Request, payload: AgentRunRequest) -> StreamingResponse:
    return await _start_stream(request, payload)


@router.get("/runs/stream")
async def stream_agent_run_get(
    request: Request,
    run_id: str = Query(..., min_length=1, max_length=128),
    thread_id: str = Query(..., min_length=1, max_length=200),
    site_id: str = Query(..., min_length=1, max_length=128),
    workspace: str = Query("default", min_length=1, max_length=64),
    trigger_event_id: str | None = Query(None, max_length=128),
    trigger_reason: str | None = Query(None, max_length=500),
    query: str | None = Query(None, max_length=2000),
) -> StreamingResponse:
    try:
        payload = AgentRunRequest(
            run_id=run_id,
            thread_id=thread_id,
            workspace=workspace,
            site_id=site_id,
            trigger_event_id=trigger_event_id,
            trigger_reason=trigger_reason,
            query=query,
        )
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=json.loads(exc.json())) from exc
    return await _start_stream(request, payload)


@router.post("/runs/{thread_id}/resume")
async def resume_agent_run(
    request: Request,
    thread_id: str,
    payload: ApprovalResumeRequest,
) -> StreamingResponse:
    service = _service(request)
    try:
        run_id = await service.validate_resumable(thread_id)
    except ThreadNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ThreadNotAwaitingApprovalError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return _stream_response(
        request=request,
        runner=lambda emitter: service.resume_run(thread_id, payload, emitter, run_id=run_id),
        run_id=run_id,
        thread_id=thread_id,
        interrupt_already_sent=True,
    )


@router.get("/runs/{thread_id}")
async def get_agent_run(request: Request, thread_id: str) -> dict[str, Any]:
    service = _service(request)
    try:
        return await service.get_run(thread_id)
    except ThreadNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
