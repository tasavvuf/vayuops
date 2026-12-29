from datetime import UTC, datetime
from typing import Any

import pytest
from pydantic import ValidationError

from app.agent.schemas import (
    ACTION_CATALOG,
    ActionPlanDraft,
    AgentRunRequest,
    ApprovalResumeRequest,
    DraftAction,
    EditedAction,
    EditedPlanPayload,
    action_catalog_prompt,
)
from app.agent.tracing import TraceEmitter, emitter_from_config


def test_action_plan_draft_accepts_catalog_tagged_actions() -> None:
    plan = ActionPlanDraft.model_validate(
        {
            "summary": "Gusts exceed the severe threshold; ready the yard.",
            "severity": "high",
            "recommended_actions": [
                {
                    "action_type": "flag_route_delay",
                    "side_effect": "mutating",
                    "reason": "Gust front crosses the terminal in three hours.",
                    "parameters": [
                        {"key": "lane", "value": "berth-4"},
                        {"key": "delay_hours", "value": "4"},
                    ],
                },
                {
                    "action_type": "recheck_forecast",
                    "side_effect": "read",
                    "reason": "Confirm the gust peak timing.",
                    "parameters": [],
                },
            ],
            "citations": ["chunk-2", " chunk-2 ", "chunk-1", ""],
            "uncertainty_notes": ["Gust timing is two hours uncertain.", "  "],
            "confidence": 0.72,
        }
    )

    assert plan.severity == "high"
    assert [action.action_type for action in plan.recommended_actions] == [
        "flag_route_delay",
        "recheck_forecast",
    ]
    first = plan.recommended_actions[0]
    assert first.parameters_as_dict() == {"lane": "berth-4", "delay_hours": "4"}
    # Blank and duplicate citation ids are cleaned.
    assert plan.citations == ["chunk-2", "chunk-1"]
    assert plan.uncertainty_notes == ["Gust timing is two hours uncertain."]


def test_side_effect_tag_is_enforced_against_catalog() -> None:
    with pytest.raises(ValidationError, match="mutating action"):
        DraftAction.model_validate(
            {
                "action_type": "dispatch_webhook_alert",
                "side_effect": "read",
                "reason": "Pretend the alert is read-only.",
                "parameters": [],
            }
        )
    assert ACTION_CATALOG["flag_route_delay"].side_effect == "mutating"
    assert ACTION_CATALOG["recheck_forecast"].side_effect == "read"


def test_unknown_action_type_and_bad_fields_fail_validation() -> None:
    with pytest.raises(ValidationError):
        DraftAction.model_validate(
            {"action_type": "send_email", "side_effect": "read", "reason": "x", "parameters": []}
        )
    with pytest.raises(ValidationError, match="duplicate parameter key"):
        DraftAction.model_validate(
            {
                "action_type": "flag_route_delay",
                "side_effect": "mutating",
                "reason": "Delay",
                "parameters": [
                    {"key": "lane", "value": "a"},
                    {"key": "lane", "value": "b"},
                ],
            }
        )
    with pytest.raises(ValidationError, match="blank value"):
        DraftAction.model_validate(
            {
                "action_type": "flag_route_delay",
                "side_effect": "mutating",
                "reason": "Delay",
                "parameters": [{"key": "lane", "value": "  "}],
            }
        )
    with pytest.raises(ValidationError, match="confidence"):
        ActionPlanDraft.model_validate(
            {
                "summary": "s",
                "severity": "low",
                "recommended_actions": [],
                "citations": [],
                "uncertainty_notes": [],
                "confidence": 1.2,
            }
        )
    with pytest.raises(ValidationError, match="at most 8 actions"):
        ActionPlanDraft.model_validate(
            {
                "summary": "s",
                "severity": "low",
                "recommended_actions": [
                    {
                        "action_type": "recheck_forecast",
                        "side_effect": "read",
                        "reason": "check",
                        "parameters": [],
                    }
                ]
                * 9,
                "citations": [],
                "uncertainty_notes": [],
                "confidence": 0.5,
            }
        )


def test_catalog_prompt_lists_every_action_and_side_effect() -> None:
    prompt = action_catalog_prompt()
    for action_type, spec in ACTION_CATALOG.items():
        assert action_type in prompt
        assert f"[{spec.side_effect}]" in prompt


def test_edited_plan_payload_validates_partial_edits() -> None:
    payload = EditedPlanPayload.model_validate(
        {
            "severity": "critical",
            "recommended_actions": [
                {
                    "action_type": "create_incident_ticket",
                    "reason": "Operator escalated to critical.",
                    "parameters": {"priority": "p1"},
                    "side_effect": "mutating",
                }
            ],
            "citations": ["chunk-1", "chunk-1", " "],
            "uncertainty_notes": ["Operator note", " "],
        }
    )
    assert payload.severity == "critical"
    assert payload.recommended_actions is not None
    assert payload.citations == ["chunk-1"]
    assert payload.uncertainty_notes == ["Operator note"]
    dumped = payload.recommended_actions[0].to_plan_action(0)
    assert dumped == {
        "action_index": 0,
        "action_type": "create_incident_ticket",
        "side_effect": "mutating",
        "reason": "Operator escalated to critical.",
        "parameters": {"priority": "p1"},
    }

    with pytest.raises(ValidationError, match="at least one field"):
        EditedPlanPayload.model_validate({})
    with pytest.raises(ValidationError, match="Extra inputs"):
        EditedPlanPayload.model_validate({"summary": "ok", "unknown": "nope"})
    with pytest.raises(ValidationError, match="not read"):
        EditedAction.model_validate(
            {
                "action_type": "flag_route_delay",
                "reason": "x",
                "parameters": {},
                "side_effect": "read",
            }
        )


def test_approval_resume_request_consistency() -> None:
    approve = ApprovalResumeRequest.model_validate(
        {"decision": "approve", "reason_tag": "good", "notes": "  looks right "}
    )
    assert approve.notes == "looks right"
    assert approve.edited_payload is None

    with pytest.raises(ValidationError, match="edited_payload is required"):
        ApprovalResumeRequest.model_validate({"decision": "edit", "reason_tag": "good"})
    with pytest.raises(ValidationError, match="only allowed"):
        ApprovalResumeRequest.model_validate(
            {
                "decision": "reject",
                "reason_tag": "unsafe_action",
                "edited_payload": {"summary": "nope"},
            }
        )
    with pytest.raises(ValidationError):
        ApprovalResumeRequest.model_validate({"decision": "approve", "reason_tag": "fine"})


def test_agent_run_request_validates_workspace_and_ids() -> None:
    request = AgentRunRequest.model_validate(
        {
            "run_id": "run-1",
            "thread_id": "thread-1",
            "workspace": " North-Region ",
            "site_id": "site-1",
            "query": "Check berth closures",
        }
    )
    assert request.workspace == "north-region"
    with pytest.raises(ValidationError):
        AgentRunRequest.model_validate(
            {"run_id": "run-1", "thread_id": "t", "workspace": "bad slug!", "site_id": "s"}
        )
    with pytest.raises(ValidationError):
        AgentRunRequest.model_validate(
            {"run_id": " ", "thread_id": "t", "workspace": "default", "site_id": "s"}
        )


def test_trace_emitter_sequences_events_and_dedupes_interrupt() -> None:
    received: list[dict[str, Any]] = []
    emitter = TraceEmitter("run-1", "thread-1", on_event=received.append)

    first = emitter.emit("run_start", site_id="site-1")
    second = emitter.emit("node_start", node="gather_context")
    interrupt_event = emitter.emit("interrupt", payload={"run_id": "run-1"})
    duplicate = emitter.emit("interrupt", payload={"run_id": "run-1"})

    assert first and second and interrupt_event and duplicate is None
    assert [event["seq"] for event in received] == [1, 2, 3]
    assert received == emitter.events
    assert received[0]["run_id"] == "run-1"
    assert received[0]["thread_id"] == "thread-1"
    assert datetime.fromisoformat(received[0]["timestamp"]).tzinfo == UTC


def test_trace_emitter_can_mark_interrupt_as_already_sent_for_resume() -> None:
    emitter = TraceEmitter("run-1", "thread-1", interrupt_already_sent=True)
    assert emitter.emit("interrupt", payload={"run_id": "run-1"}) is None
    approval = emitter.emit("approval", decision="approve")
    assert approval is not None and approval["seq"] == 1


def test_trace_emitter_swallows_hook_errors() -> None:
    def broken(_event: dict[str, Any]) -> None:
        raise RuntimeError("sink down")

    emitter = TraceEmitter("run-1", "thread-1", on_event=broken)
    event = emitter.emit("node_end", node="score_risk")
    assert event is not None and event["seq"] == 1
    assert len(emitter.events) == 1


def test_emitter_from_config_handles_missing_or_wrong_values() -> None:
    emitter = TraceEmitter("run-1", "thread-1")
    assert emitter_from_config(None) is None
    assert emitter_from_config({"configurable": {"emitter": "nope"}}) is None
    assert emitter_from_config({"configurable": {"emitter": emitter}}) is emitter
