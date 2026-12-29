"""Structured contracts for the VayuOps agent.

The LLM-facing models avoid free-form dictionaries because Gemini's structured
output schema does not support ``additionalProperties``. Actions carry their
parameters as a list of key/value pairs in the draft and are normalized to a
plain dict once validated. Side-effect tags are always checked against the
server-side action catalog; the model cannot reclassify a mutating action as
read-only by claiming a different tag.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SideEffect = Literal["read", "mutating"]
Severity = Literal["low", "moderate", "high", "critical"]
Decision = Literal["approve", "edit", "reject"]
ReasonTag = Literal[
    "bad_retrieval",
    "wrong_severity",
    "unsafe_action",
    "hallucinated_sop",
    "good",
]
ActionType = Literal[
    "flag_route_delay",
    "create_incident_ticket",
    "dispatch_webhook_alert",
    "recheck_forecast",
    "request_weather_refresh",
]

MAX_ACTIONS = 8
_WORKSPACE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


@dataclass(frozen=True)
class ActionSpec:
    action_type: str
    side_effect: SideEffect
    title: str
    description: str
    parameter_hints: tuple[str, ...]


ACTION_CATALOG: dict[str, ActionSpec] = {
    "flag_route_delay": ActionSpec(
        action_type="flag_route_delay",
        side_effect="mutating",
        title="Flag route delay",
        description="Mark a route, lane, or shipment as delayed in dispatch systems.",
        parameter_hints=("route_id", "lane", "delay_hours", "effective_from", "reason"),
    ),
    "create_incident_ticket": ActionSpec(
        action_type="create_incident_ticket",
        side_effect="mutating",
        title="Create incident ticket",
        description="Open an incident ticket for the operations team to track the disruption.",
        parameter_hints=("title", "priority", "assignee", "site_id", "details"),
    ),
    "dispatch_webhook_alert": ActionSpec(
        action_type="dispatch_webhook_alert",
        side_effect="mutating",
        title="Dispatch webhook alert",
        description="Queue an external alert to the approved workspace webhook endpoint.",
        parameter_hints=("channel", "audience", "message"),
    ),
    "recheck_forecast": ActionSpec(
        action_type="recheck_forecast",
        side_effect="read",
        title="Recheck forecast",
        description="Re-evaluate the forecast window for the site without changing anything.",
        parameter_hints=("site_id", "hours"),
    ),
    "request_weather_refresh": ActionSpec(
        action_type="request_weather_refresh",
        side_effect="read",
        title="Request weather refresh",
        description="Request a fresh weather snapshot pull for the site.",
        parameter_hints=("site_id",),
    ),
}


def action_catalog_prompt() -> str:
    """Render the catalog compactly for the drafting system prompt."""

    lines: list[str] = []
    for spec in ACTION_CATALOG.values():
        hints = ", ".join(spec.parameter_hints)
        lines.append(
            f"- {spec.action_type} [{spec.side_effect}]: {spec.description} "
            f"Suggested parameter keys: {hints}."
        )
    return "\n".join(lines)


def _require_text(value: str, field_name: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} cannot be blank")
    return cleaned


def _clean_notes(notes: list[str]) -> list[str]:
    return [item.strip() for item in notes if item and item.strip()]


def _clean_ids(ids: list[str]) -> list[str]:
    seen: set[str] = set()
    cleaned: list[str] = []
    for raw in ids:
        value = raw.strip()
        if value and value not in seen:
            seen.add(value)
            cleaned.append(value)
    return cleaned


class ActionParameter(BaseModel):
    key: str
    value: str

    @field_validator("key")
    @classmethod
    def _key_not_blank(cls, value: str) -> str:
        return _require_text(value, "parameter key")


class DraftAction(BaseModel):
    action_type: ActionType
    side_effect: SideEffect
    reason: str
    parameters: list[ActionParameter] = Field(default_factory=list)

    @field_validator("reason")
    @classmethod
    def _reason_not_blank(cls, value: str) -> str:
        return _require_text(value, "action reason")

    @model_validator(mode="after")
    def _validate_against_catalog(self) -> DraftAction:
        spec = ACTION_CATALOG[self.action_type]
        if self.side_effect != spec.side_effect:
            raise ValueError(
                f"{self.action_type} is a {spec.side_effect} action, "
                f"not {self.side_effect}; use the side_effect from the catalog"
            )
        seen: set[str] = set()
        for parameter in self.parameters:
            if parameter.key in seen:
                raise ValueError(f"duplicate parameter key: {parameter.key}")
            seen.add(parameter.key)
            if not parameter.value.strip():
                raise ValueError(f"parameter {parameter.key} cannot have a blank value")
        return self

    def parameters_as_dict(self) -> dict[str, str]:
        return {parameter.key: parameter.value for parameter in self.parameters}


class ActionPlanDraft(BaseModel):
    """Schema the hosted LLM must return for the action plan."""

    summary: str
    severity: Severity
    recommended_actions: list[DraftAction] = Field(default_factory=list)
    citations: list[str] = Field(default_factory=list)
    uncertainty_notes: list[str] = Field(default_factory=list)
    confidence: float

    @field_validator("summary")
    @classmethod
    def _summary_not_blank(cls, value: str) -> str:
        return _require_text(value, "summary")

    @field_validator("confidence")
    @classmethod
    def _confidence_range(cls, value: float) -> float:
        if not math.isfinite(value) or value < 0.0 or value > 1.0:
            raise ValueError("confidence must be between 0 and 1")
        return value

    @model_validator(mode="after")
    def _limits(self) -> ActionPlanDraft:
        if len(self.recommended_actions) > MAX_ACTIONS:
            raise ValueError(f"at most {MAX_ACTIONS} actions are allowed")
        self.citations = _clean_ids(self.citations)
        self.uncertainty_notes = _clean_notes(self.uncertainty_notes)
        return self


class EditedAction(BaseModel):
    """One operator-edited action from the gateway."""

    model_config = ConfigDict(extra="forbid")

    action_type: ActionType
    reason: str
    parameters: dict[str, str] = Field(default_factory=dict)
    side_effect: SideEffect | None = None

    @field_validator("reason")
    @classmethod
    def _reason_not_blank(cls, value: str) -> str:
        return _require_text(value, "action reason")

    @field_validator("parameters")
    @classmethod
    def _parameters_clean(cls, value: dict[str, str]) -> dict[str, str]:
        cleaned: dict[str, str] = {}
        for key, raw in value.items():
            name = _require_text(key, "parameter key")
            if name in cleaned:
                raise ValueError(f"duplicate parameter key: {name}")
            if not isinstance(raw, str):
                raise ValueError(f"parameter {name} must be a string")
            if not raw.strip():
                raise ValueError(f"parameter {name} cannot have a blank value")
            cleaned[name] = raw
        return cleaned

    @model_validator(mode="after")
    def _side_effect_matches_catalog(self) -> EditedAction:
        expected = ACTION_CATALOG[self.action_type].side_effect
        if self.side_effect is not None and self.side_effect != expected:
            raise ValueError(
                f"{self.action_type} is a {expected} action, not {self.side_effect}"
            )
        return self

    def to_plan_action(self, index: int) -> dict[str, Any]:
        return {
            "action_index": index,
            "action_type": self.action_type,
            "side_effect": ACTION_CATALOG[self.action_type].side_effect,
            "reason": self.reason,
            "parameters": dict(self.parameters),
        }


class EditedPlanPayload(BaseModel):
    """Partial plan edit; only supplied fields override the draft."""

    model_config = ConfigDict(extra="forbid")

    summary: str | None = None
    severity: Severity | None = None
    recommended_actions: list[EditedAction] | None = None
    citations: list[str] | None = None
    uncertainty_notes: list[str] | None = None
    confidence: float | None = None

    @field_validator("summary")
    @classmethod
    def _summary_not_blank(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _require_text(value, "summary")

    @field_validator("confidence")
    @classmethod
    def _confidence_range(cls, value: float | None) -> float | None:
        if value is None:
            return None
        if not math.isfinite(value) or value < 0.0 or value > 1.0:
            raise ValueError("confidence must be between 0 and 1")
        return value

    @field_validator("citations")
    @classmethod
    def _citations_clean(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _clean_ids(value)

    @field_validator("uncertainty_notes")
    @classmethod
    def _notes_clean(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _clean_notes(value)

    @model_validator(mode="after")
    def _has_edits(self) -> EditedPlanPayload:
        if not self.model_fields_set:
            raise ValueError("edited_payload must change at least one field")
        if self.recommended_actions is not None and len(self.recommended_actions) > MAX_ACTIONS:
            raise ValueError(f"at most {MAX_ACTIONS} actions are allowed")
        return self


class ApprovalResumeRequest(BaseModel):
    """Operator decision posted to resume an interrupted run."""

    decision: Decision
    reason_tag: ReasonTag
    edited_payload: EditedPlanPayload | None = None
    notes: str | None = Field(default=None, max_length=2000)

    @field_validator("notes")
    @classmethod
    def _notes_normalized(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @model_validator(mode="after")
    def _decision_payload_consistency(self) -> ApprovalResumeRequest:
        if self.decision == "edit" and self.edited_payload is None:
            raise ValueError("edited_payload is required when decision is edit")
        if self.decision != "edit" and self.edited_payload is not None:
            raise ValueError("edited_payload is only allowed when decision is edit")
        return self


class AgentRunRequest(BaseModel):
    """Body for starting an agent run over one monitored site."""

    run_id: str = Field(min_length=1, max_length=128)
    thread_id: str = Field(min_length=1, max_length=200)
    workspace: str = Field(default="default", max_length=64)
    site_id: str = Field(min_length=1, max_length=128)
    trigger_event_id: str | None = Field(default=None, max_length=128)
    trigger_reason: str | None = Field(default=None, max_length=500)
    query: str | None = Field(default=None, max_length=2000)

    @field_validator("workspace")
    @classmethod
    def _workspace_slug(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if not _WORKSPACE_RE.match(cleaned):
            raise ValueError(
                "workspace must be 1-64 lowercase letters, digits, hyphens, or underscores"
            )
        return cleaned

    @field_validator("run_id", "thread_id", "site_id")
    @classmethod
    def _required_ids(cls, value: str) -> str:
        return _require_text(value, "identifier")
