"""LangGraph state machine for the VayuOps operations agent.

Nodes run in order: gather_context -> score_risk -> retrieve_sops ->
draft_action_plan -> human_approval_gate (when approval is required) ->
finalize_execution. The graph never performs external side effects. Approval is
a dynamic ``interrupt()`` inside ``human_approval_gate``; the node re-runs from
the top on resume, so it only validates the resume payload and returns state
updates. Delivery of approved actions is the gateway's job.

State values are plain JSON-compatible dicts, lists, strings, numbers, and
booleans so LangGraph's strict msgpack serializer can persist checkpoints.
"""

from __future__ import annotations

import logging
import operator
import time
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Any, Protocol, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt
from pydantic import ValidationError

from app.agent.planning import (
    apply_edited_plan,
    apply_plan_guards,
    lexical_evidence_coverage,
)
from app.agent.prompts import SYSTEM_PROMPT, build_rag_query, build_user_prompt
from app.agent.schemas import (
    ActionPlanDraft,
    AgentRunRequest,
    ApprovalResumeRequest,
)
from app.agent.tools import (
    SiteTools,
    ToolInputError,
    summarize_hazards,
    summarize_site_metadata,
    summarize_weather,
)
from app.agent.tracing import emitter_from_config
from app.config import Settings
from app.llm.client import LLMClient
from app.ml.baseline import baseline_from_rows
from app.ml.service import persist_prediction
from app.rag.service import WorkspaceNotFoundError
from app.store import Store

logger = logging.getLogger(__name__)
Event = dict[str, Any]


class SopSearchService(Protocol):
    def search(
        self,
        *,
        workspace_slug: str,
        query: str,
        mode: str = "hybrid",
        limit: int = 5,
        use_reranker: bool = False,
    ) -> dict[str, Any]: ...


class RiskScorer(Protocol):
    model_version: str

    def predict(
        self,
        rows: Any,
        *,
        thresholds: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]: ...


class AgentGraphState(TypedDict, total=False):
    run_id: str
    thread_id: str
    workspace: str
    site_id: str
    trigger_event_id: str | None
    trigger_reason: str | None
    query: str | None

    site: dict[str, Any]
    requires_approval_policy: bool
    weather: dict[str, Any]
    hazards: dict[str, Any]

    risk: dict[str, Any]

    retrieval: dict[str, Any]
    insufficient_sop_evidence: bool

    summary: str
    severity: str
    proposed_actions: list[dict[str, Any]]
    citations: list[dict[str, Any]]
    uncertainty_notes: list[str]
    confidence: float
    llm_meta: dict[str, Any]
    dropped_citation_ids: list[str]
    withheld_mutating_actions: list[str]

    requires_human_approval: bool
    decision: str | None
    reason_tag: str | None
    approval_notes: str | None
    edited_payload: dict[str, Any] | None

    disposition: str
    final_payload: dict[str, Any]

    trace_events: Annotated[list[Event], operator.add]


@dataclass(frozen=True)
class AgentDeps:
    store: Store
    settings: Settings
    rag: SopSearchService
    llm: LLMClient
    predictor: RiskScorer | None = None


def _elapsed_ms(started: float) -> int:
    return max(0, int(round((time.perf_counter() - started) * 1000)))


def _emit(config: RunnableConfig, event_type: str, **payload: Any) -> Event | None:
    emitter = emitter_from_config(config)
    if emitter is None:
        return None
    return emitter.emit(event_type, **payload)


def _collect(events: list[Event], event: Event | None) -> None:
    if event is not None:
        events.append(event)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        moment = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
        return moment.astimezone(UTC).isoformat()
    return str(value)


def _risk_summary(risk: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "score_source": risk.get("score_source"),
        "pytorch_score": risk.get("pytorch_score"),
        "rule_baseline_score": risk.get("rule_baseline_score"),
        "score_delta": risk.get("score_delta"),
        "risk_class": risk.get("risk_class"),
        "rule_baseline_class": risk.get("rule_baseline_class"),
        "agreement": risk.get("agreement"),
        "window_end": risk.get("window_end"),
        "snapshot_count": risk.get("snapshot_count"),
        "note": risk.get("note"),
    }


def build_graph(deps: AgentDeps, *, checkpointer: Any = None) -> Any:
    """Compile the agent graph with store/RAG/LLM dependencies bound in closures."""

    async def gather_context(state: AgentGraphState, config: RunnableConfig) -> dict[str, Any]:
        started = time.perf_counter()
        events: list[Event] = []
        _collect(events, _emit(config, "node_start", node="gather_context"))
        tools = SiteTools(deps.store)
        site_id = state["site_id"]
        try:
            metadata = tools.list_site_metadata(site_id)
            site = metadata["sites"][0]
            _collect(
                events,
                _emit(
                    config,
                    "tool_call",
                    tool="list_site_metadata",
                    input={"site_id": site_id},
                    output_summary=summarize_site_metadata(metadata),
                    ok=True,
                ),
            )
            weather = tools.get_weather_forecast(site_id)
            _collect(
                events,
                _emit(
                    config,
                    "tool_call",
                    tool="get_weather_forecast",
                    input={"site_id": site_id, "limit": 12},
                    output_summary=summarize_weather(weather),
                    ok=True,
                ),
            )
            hazards = tools.get_nearby_hazards(site_id)
            _collect(
                events,
                _emit(
                    config,
                    "tool_call",
                    tool="get_nearby_hazards",
                    input={"site_id": site_id, "max_distance_km": 500.0},
                    output_summary=summarize_hazards(hazards),
                    ok=True,
                ),
            )
        except ToolInputError:
            raise

        _collect(
            events,
            _emit(
                config,
                "node_end",
                node="gather_context",
                latency_ms=_elapsed_ms(started),
                site_name=site["name"],
                snapshot_count=weather["snapshot_count"],
                hazard_count=hazards["hazard_count"],
                requires_approval=bool(site.get("requires_approval", True)),
            ),
        )
        return {
            "site": site,
            "requires_approval_policy": bool(site.get("requires_approval", True)),
            "weather": weather,
            "hazards": hazards,
            "trace_events": events,
        }

    async def score_risk(state: AgentGraphState, config: RunnableConfig) -> dict[str, Any]:
        started = time.perf_counter()
        events: list[Event] = []
        _collect(events, _emit(config, "node_start", node="score_risk"))
        site = state["site"]
        rows = sorted(
            deps.store.list_weather_snapshots(site["id"], limit=48),
            key=lambda row: row["observed_at"],
        )
        thresholds = site.get("risk_thresholds") or {}
        risk: dict[str, Any] = {
            "score_source": "unavailable",
            "pytorch_score": None,
            "rule_baseline_score": None,
            "score_delta": None,
            "risk_class": None,
            "rule_baseline_class": None,
            "agreement": None,
            "confidence": None,
            "model_version": None,
            "prediction_id": None,
            "window_end": _iso(rows[-1]["observed_at"]) if rows else None,
            "snapshot_count": len(rows),
            "note": None,
        }
        notes: list[str] = []

        baseline: dict[str, Any] | None = None
        if not rows:
            notes.append("no weather snapshots stored for this site")
        else:
            try:
                baseline = baseline_from_rows(rows, thresholds)
                risk["rule_baseline_score"] = float(baseline["rule_baseline_score"])
                risk["rule_baseline_class"] = int(baseline["rule_baseline_class"])
            except ValueError as exc:
                notes.append(f"rule baseline unavailable: {exc}")

        predictor = deps.predictor
        if predictor is None:
            if rows:
                notes.append("pytorch predictor is not loaded; rule baseline only")
                if baseline is not None:
                    risk["score_source"] = "baseline_only"
        else:
            try:
                result = predictor.predict(rows, thresholds=thresholds)
            except ValueError as exc:
                notes.append(f"pytorch predictor unavailable for this window: {exc}")
                if baseline is not None:
                    risk["score_source"] = "baseline_only"
            else:
                prediction_id: str | None = None
                try:
                    prediction_id = persist_prediction(deps.store, site["id"], result)
                except Exception as exc:  # pragma: no cover - storage failure path
                    logger.exception("failed to persist risk prediction for site %s", site["id"])
                    notes.append(f"risk prediction was not persisted: {exc}")
                pytorch_score = float(result["pytorch_score"])
                rule_score = float(
                    result.get(
                        "rule_baseline_score",
                        baseline["rule_baseline_score"] if baseline is not None else 0.0,
                    )
                )
                risk_class = int(result["risk_class"])
                rule_class = int(
                    result.get(
                        "rule_baseline_class",
                        baseline["rule_baseline_class"] if baseline is not None else 0,
                    )
                )
                risk.update(
                    {
                        "score_source": "pytorch",
                        "pytorch_score": pytorch_score,
                        "rule_baseline_score": rule_score,
                        "score_delta": round(pytorch_score - rule_score, 6),
                        "risk_class": risk_class,
                        "rule_baseline_class": rule_class,
                        "agreement": risk_class == rule_class,
                        "confidence": float(result["confidence"]),
                        "model_version": str(result["model_version"]),
                        "prediction_id": prediction_id,
                        "window_end": _iso(result.get("window_end")) or risk["window_end"],
                    }
                )

        risk["note"] = "; ".join(notes) if notes else None
        _collect(
            events,
            _emit(
                config,
                "node_end",
                node="score_risk",
                latency_ms=_elapsed_ms(started),
                **_risk_summary(risk),
            ),
        )
        return {"risk": risk, "trace_events": events}

    async def retrieve_sops(state: AgentGraphState, config: RunnableConfig) -> dict[str, Any]:
        started = time.perf_counter()
        events: list[Event] = []
        _collect(events, _emit(config, "node_start", node="retrieve_sops"))
        site = state["site"]
        risk = state.get("risk") or {}
        hazards = (state.get("hazards") or {}).get("hazards") or []
        query = build_rag_query(
            site=site,
            hazards=hazards,
            risk=risk,
            trigger_reason=state.get("trigger_reason"),
            query=state.get("query"),
        )
        limit = int(deps.settings.agent_rag_limit)
        threshold = float(deps.settings.agent_abstention_min_dense_score)
        workspace = state["workspace"]
        workspace_found = True
        search_started = time.perf_counter()
        try:
            result = deps.rag.search(
                workspace_slug=workspace,
                query=query,
                mode="hybrid",
                limit=limit,
                use_reranker=False,
            )
        except WorkspaceNotFoundError:
            workspace_found = False
            result = {
                "citations": [],
                "untrusted_context": "",
                "dense_candidates": 0,
                "lexical_candidates": 0,
            }
        latency_ms = round((time.perf_counter() - search_started) * 1000.0, 2)

        citations = [dict(item) for item in result.get("citations") or []]
        dense_scores = [
            float(item["dense_score"]) for item in citations if item.get("dense_score") is not None
        ]
        best_dense = max(dense_scores) if dense_scores else None
        lexical_hits = [
            item
            for item in citations
            if item.get("lexical_rank") is not None or item.get("lexical_score") is not None
        ]
        top_lexical = (
            min(
                lexical_hits,
                key=lambda item: (
                    item.get("lexical_rank") if item.get("lexical_rank") is not None else 10_000,
                    -float(item.get("lexical_score") or 0.0),
                ),
            )
            if lexical_hits
            else None
        )
        lexical_coverage = (
            lexical_evidence_coverage(
                query,
                top_lexical.get("heading_path"),
                top_lexical.get("excerpt"),
            )
            if top_lexical is not None
            else 0.0
        )
        lexical_coverage_floor = float(deps.settings.agent_abstention_min_lexical_coverage)
        if not citations or best_dense is None:
            insufficient = True
            abstention_reason = "no_sop_evidence"
        elif best_dense < threshold and lexical_coverage < lexical_coverage_floor:
            insufficient = True
            abstention_reason = "below_abstention_threshold"
        else:
            insufficient = False
            abstention_reason = None

        retrieval = {
            "query": query,
            "mode": "hybrid",
            "limit": limit,
            "workspace": workspace,
            "workspace_found": workspace_found,
            "candidate_count": len(citations),
            "best_dense_score": best_dense,
            "abstention_threshold": threshold,
            "lexical_coverage": round(lexical_coverage, 4),
            "lexical_coverage_threshold": lexical_coverage_floor,
            "insufficient_sop_evidence": insufficient,
            "abstention_reason": abstention_reason,
            "citations": citations,
            "untrusted_context": str(result.get("untrusted_context") or ""),
            "dense_candidates": result.get("dense_candidates"),
            "lexical_candidates": result.get("lexical_candidates"),
            "latency_ms": latency_ms,
        }
        citation_ids = [str(item["chunk_id"]) for item in citations]
        _collect(
            events,
            _emit(
                config,
                "retrieval",
                workspace=workspace,
                workspace_found=workspace_found,
                query=query,
                candidate_count=len(citations),
                citation_ids=citation_ids,
                best_dense_score=best_dense,
                abstention_threshold=threshold,
                lexical_coverage=round(lexical_coverage, 4),
                lexical_coverage_threshold=lexical_coverage_floor,
                insufficient_sop_evidence=insufficient,
                abstention_reason=abstention_reason,
                latency_ms=latency_ms,
            ),
        )
        _collect(
            events,
            _emit(
                config,
                "node_end",
                node="retrieve_sops",
                latency_ms=_elapsed_ms(started),
                candidate_count=len(citations),
                citation_count=len(citations),
                best_dense_score=best_dense,
                lexical_coverage=round(lexical_coverage, 4),
                insufficient_sop_evidence=insufficient,
            ),
        )
        return {
            "retrieval": retrieval,
            "insufficient_sop_evidence": insufficient,
            "trace_events": events,
        }

    async def draft_action_plan(state: AgentGraphState, config: RunnableConfig) -> dict[str, Any]:
        started = time.perf_counter()
        events: list[Event] = []
        _collect(events, _emit(config, "node_start", node="draft_action_plan"))

        def on_llm_event(raw: dict[str, Any]) -> None:
            event_type = str(raw.get("type") or "llm_event")
            payload = {key: value for key, value in raw.items() if key != "type"}
            _collect(events, _emit(config, event_type, **payload))

        result = await deps.llm.generate_structured(
            schema=ActionPlanDraft,
            system_prompt=SYSTEM_PROMPT,
            user_prompt=build_user_prompt(state),
            purpose="draft_action_plan",
            on_event=on_llm_event,
        )
        _collect(
            events,
            _emit(
                config,
                "llm_call",
                purpose="draft_action_plan",
                schema="ActionPlanDraft",
                model_used=result.model_used,
                provider=result.provider,
                prompt_tokens=result.prompt_tokens,
                completion_tokens=result.completion_tokens,
                estimated_cost_usd=result.estimated_cost_usd,
                ttft_ms=result.ttft_ms,
                total_latency_ms=result.total_latency_ms,
                retry_count=result.retry_count,
                fallback_used=result.fallback_used,
                confidence=float(result.output.confidence),
            ),
        )

        retrieval = state.get("retrieval") or {}
        insufficient = bool(state.get("insufficient_sop_evidence"))
        guarded = apply_plan_guards(
            result.output,
            retrieved_citations=retrieval.get("citations") or [],
            insufficient_sop_evidence=insufficient,
        )
        _collect(
            events,
            _emit(
                config,
                "citation_filter",
                source="draft_action_plan",
                kept_count=len(guarded.citations),
                dropped_count=len(guarded.dropped_citation_ids),
                kept_citation_ids=[citation["chunk_id"] for citation in guarded.citations],
                dropped_citation_ids=guarded.dropped_citation_ids,
                insufficient_sop_evidence=insufficient,
            ),
        )
        if insufficient or guarded.withheld_mutating_actions:
            guard_reason = "sop_evidence_below_threshold" if insufficient else "untrusted_retrieval"
            _collect(
                events,
                _emit(
                    config,
                    "action_guard",
                    insufficient_sop_evidence=insufficient,
                    withheld_mutating_actions=guarded.withheld_mutating_actions,
                    withheld_count=len(guarded.withheld_mutating_actions),
                    reason=guard_reason,
                ),
            )

        requires_human_approval = bool(state.get("requires_approval_policy", True)) and any(
            action["side_effect"] == "mutating" for action in guarded.proposed_actions
        )
        mutating_count = sum(
            1 for action in guarded.proposed_actions if action["side_effect"] == "mutating"
        )
        _collect(
            events,
            _emit(
                config,
                "node_end",
                node="draft_action_plan",
                latency_ms=_elapsed_ms(started),
                severity=guarded.severity,
                action_count=len(guarded.proposed_actions),
                mutating_action_count=mutating_count,
                citation_count=len(guarded.citations),
                requires_human_approval=requires_human_approval,
                withheld_mutating_action_count=len(guarded.withheld_mutating_actions),
            ),
        )
        return {
            "summary": guarded.summary,
            "severity": guarded.severity,
            "proposed_actions": guarded.proposed_actions,
            "citations": guarded.citations,
            "uncertainty_notes": guarded.uncertainty_notes,
            "confidence": guarded.confidence,
            "dropped_citation_ids": guarded.dropped_citation_ids,
            "withheld_mutating_actions": guarded.withheld_mutating_actions,
            "requires_human_approval": requires_human_approval,
            "llm_meta": {**result.meta(), "purpose": "draft_action_plan"},
            "trace_events": events,
        }

    async def human_approval_gate(state: AgentGraphState, config: RunnableConfig) -> dict[str, Any]:
        started = time.perf_counter()
        events: list[Event] = []
        _collect(events, _emit(config, "node_start", node="human_approval_gate"))
        site = state.get("site") or {}
        payload: dict[str, Any] = {
            "run_id": state["run_id"],
            "thread_id": state["thread_id"],
            "workspace": state["workspace"],
            "site_id": site.get("id", state["site_id"]),
            "site_name": site.get("name"),
            "severity": state["severity"],
            "summary": state["summary"],
            "confidence": state["confidence"],
            "proposed_actions": state["proposed_actions"],
            "citations": state.get("citations") or [],
            "uncertainty_notes": state.get("uncertainty_notes") or [],
            "risk_comparison": state.get("risk") or {},
            "insufficient_sop_evidence": bool(state.get("insufficient_sop_evidence")),
        }
        _collect(events, _emit(config, "interrupt", payload=payload))

        resume_value = interrupt(payload)
        try:
            request = ApprovalResumeRequest.model_validate(resume_value)
        except ValidationError as exc:
            raise ValueError(f"invalid approval resume payload: {exc}") from exc

        updates: dict[str, Any] = {
            "decision": request.decision,
            "reason_tag": request.reason_tag,
            "approval_notes": request.notes,
            "edited_payload": None,
        }
        edited_fields: list[str] = []
        if request.decision == "edit":
            edit = request.edited_payload
            if edit is None:  # pragma: no cover - guarded by ApprovalResumeRequest
                raise ValueError("edited_payload is required when decision is edit")
            retrieval = state.get("retrieval") or {}
            edited = apply_edited_plan(
                edit,
                current=state,
                retrieved_citations=retrieval.get("citations") or [],
            )
            edited_fields = sorted(edit.model_fields_set)
            updates.update(
                {
                    "summary": edited.summary,
                    "severity": edited.severity,
                    "proposed_actions": edited.proposed_actions,
                    "citations": edited.citations,
                    "uncertainty_notes": edited.uncertainty_notes,
                    "confidence": edited.confidence,
                    "edited_payload": edited.normalized_payload,
                    "dropped_citation_ids": [
                        *(state.get("dropped_citation_ids") or []),
                        *edited.dropped_citation_ids,
                    ],
                }
            )
            _collect(
                events,
                _emit(
                    config,
                    "citation_filter",
                    source="operator_edit",
                    kept_count=len(edited.citations),
                    dropped_count=len(edited.dropped_citation_ids),
                    kept_citation_ids=[citation["chunk_id"] for citation in edited.citations],
                    dropped_citation_ids=edited.dropped_citation_ids,
                    insufficient_sop_evidence=bool(state.get("insufficient_sop_evidence")),
                ),
            )

        _collect(
            events,
            _emit(
                config,
                "approval",
                decision=request.decision,
                reason_tag=request.reason_tag,
                notes=request.notes,
                edited_fields=edited_fields,
            ),
        )
        _collect(
            events,
            _emit(
                config,
                "node_end",
                node="human_approval_gate",
                latency_ms=_elapsed_ms(started),
                decision=request.decision,
            ),
        )
        updates["trace_events"] = events
        return updates

    async def finalize_execution(state: AgentGraphState, config: RunnableConfig) -> dict[str, Any]:
        started = time.perf_counter()
        events: list[Event] = []
        _collect(events, _emit(config, "node_start", node="finalize_execution"))
        gated = bool(state.get("requires_human_approval"))
        decision = state.get("decision")
        if not gated:
            disposition = "auto_completed"
        elif decision == "approve":
            disposition = "approved"
        elif decision == "edit":
            disposition = "edited"
        elif decision == "reject":
            disposition = "rejected"
        else:
            raise ValueError("approval decision is missing for a gated run")

        proposed = [dict(action) for action in state.get("proposed_actions") or []]
        approved_actions = [] if disposition == "rejected" else proposed
        mutating_actions = [
            action for action in approved_actions if action.get("side_effect") == "mutating"
        ]
        site = state.get("site") or {}
        retrieval = state.get("retrieval") or {}
        llm_meta = state.get("llm_meta") or {}
        operator_decision: dict[str, Any] | None = None
        if gated:
            operator_decision = {
                "decision": decision,
                "reason_tag": state.get("reason_tag"),
                "notes": state.get("approval_notes"),
            }

        final_payload: dict[str, Any] = {
            "run_id": state["run_id"],
            "thread_id": state["thread_id"],
            "workspace": state["workspace"],
            "site_id": site.get("id", state["site_id"]),
            "site_name": site.get("name"),
            "disposition": disposition,
            "severity": state["severity"],
            "summary": state["summary"],
            "confidence": state["confidence"],
            "approved_actions": approved_actions,
            "proposed_actions": proposed,
            "citations": state.get("citations") or [],
            "uncertainty_notes": state.get("uncertainty_notes") or [],
            "risk_comparison": state.get("risk") or {},
            "sop_evidence": {
                "insufficient_sop_evidence": bool(state.get("insufficient_sop_evidence")),
                "best_dense_score": retrieval.get("best_dense_score"),
                "abstention_threshold": retrieval.get("abstention_threshold"),
            },
            "operator_decision": operator_decision,
            "withheld_mutating_actions": state.get("withheld_mutating_actions") or [],
            "dropped_citation_ids": state.get("dropped_citation_ids") or [],
            "model_used": llm_meta.get("model_used"),
            "prompt_tokens": int(llm_meta.get("prompt_tokens") or 0),
            "completion_tokens": int(llm_meta.get("completion_tokens") or 0),
            "estimated_cost_usd": float(llm_meta.get("estimated_cost_usd") or 0.0),
            "ttft_ms": llm_meta.get("ttft_ms"),
            "total_latency_ms": llm_meta.get("total_latency_ms"),
            "llm_retry_count": int(llm_meta.get("retry_count") or 0),
            "llm_fallback_used": bool(llm_meta.get("fallback_used")),
        }
        _collect(
            events,
            _emit(
                config,
                "node_end",
                node="finalize_execution",
                latency_ms=_elapsed_ms(started),
                disposition=disposition,
                approved_action_count=len(approved_actions),
                approved_mutating_action_count=len(mutating_actions),
            ),
        )
        _collect(
            events,
            _emit(
                config,
                "final",
                disposition=disposition,
                severity=state["severity"],
                approved_action_count=len(approved_actions),
                approved_mutating_action_count=len(mutating_actions),
                citation_count=len(final_payload["citations"]),
                final_payload=final_payload,
            ),
        )
        return {"disposition": disposition, "final_payload": final_payload, "trace_events": events}

    def route_after_draft(state: AgentGraphState) -> str:
        if state.get("requires_human_approval"):
            return "approval"
        return "finalize"

    builder = StateGraph(AgentGraphState)
    builder.add_node("gather_context", gather_context)
    builder.add_node("score_risk", score_risk)
    builder.add_node("retrieve_sops", retrieve_sops)
    builder.add_node("draft_action_plan", draft_action_plan)
    builder.add_node("human_approval_gate", human_approval_gate)
    builder.add_node("finalize_execution", finalize_execution)
    builder.add_edge(START, "gather_context")
    builder.add_edge("gather_context", "score_risk")
    builder.add_edge("score_risk", "retrieve_sops")
    builder.add_edge("retrieve_sops", "draft_action_plan")
    builder.add_conditional_edges(
        "draft_action_plan",
        route_after_draft,
        {"approval": "human_approval_gate", "finalize": "finalize_execution"},
    )
    builder.add_edge("human_approval_gate", "finalize_execution")
    builder.add_edge("finalize_execution", END)
    return builder.compile(checkpointer=checkpointer)


def initial_state(request: AgentRunRequest) -> dict[str, Any]:
    """Translate an API run request into the initial graph state."""

    return {
        "run_id": request.run_id,
        "thread_id": request.thread_id,
        "workspace": request.workspace,
        "site_id": request.site_id,
        "trigger_event_id": request.trigger_event_id,
        "trigger_reason": request.trigger_reason,
        "query": request.query,
    }
