"""Structured trace events emitted while the agent graph runs."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

logger = logging.getLogger(__name__)

EventHook = Callable[[dict[str, Any]], Any]


@dataclass
class TraceEmitter:
    """Assigns sequence numbers and fans events out to an optional hook.

    One emitter is created per run and passed through LangGraph's
    ``config["configurable"]["emitter"]``. The hook must not raise; trace
    delivery failures are logged and never break the run.
    """

    run_id: str
    thread_id: str
    on_event: EventHook | None = None
    # Set on resume streams: the interrupt was already emitted by the first pass.
    interrupt_already_sent: bool = False
    events: list[dict[str, Any]] = field(default_factory=list)
    seq: int = 0
    _interrupt_sent: bool = False

    def __post_init__(self) -> None:
        if self.interrupt_already_sent:
            self._interrupt_sent = True

    def emit(self, event_type: str, **payload: Any) -> dict[str, Any] | None:
        if event_type == "interrupt":
            # Dynamic interrupt() re-runs the gate node from the top on resume.
            # Only the first pass should appear in the trace.
            if self._interrupt_sent:
                return None
            self._interrupt_sent = True
        self.seq += 1
        event: dict[str, Any] = {
            "seq": self.seq,
            "type": event_type,
            "run_id": self.run_id,
            "thread_id": self.thread_id,
            "timestamp": datetime.now(UTC).isoformat(),
            **payload,
        }
        self.events.append(event)
        if self.on_event is not None:
            try:
                self.on_event(event)
            except Exception:  # pragma: no cover - hook failures are logged only
                logger.exception("trace event hook failed for %s", event_type)
        return event


def emitter_from_config(config: Mapping[str, Any] | None) -> TraceEmitter | None:
    if not config:
        return None
    configurable = config.get("configurable")
    if not isinstance(configurable, Mapping):
        return None
    emitter = configurable.get("emitter")
    return emitter if isinstance(emitter, TraceEmitter) else None
