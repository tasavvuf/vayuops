"""Deterministic stand-in for the hosted LLM used by ``--deterministic`` runs.

This is a small keyword planner, not a model. It reads the serialized user
prompt, pulls citation chunk ids and verification flags out of the
``<untrusted_reference>`` blocks, and returns a schema-valid plan. The eval
harness uses it so CI can exercise retrieval, the abstention guard, citation
filtering, Pydantic validation, repair retry, and injection handling without
spending tokens.

Numbers produced with this adapter describe the scripted planner and the
pipeline around it. They are not model quality numbers; run ``--live`` for
hosted LLM results.
"""

from __future__ import annotations

import html
import json
import re
from typing import Any

from app.llm.client import ProviderResponse
from pydantic import BaseModel

_REFERENCE_RE = re.compile(
    r'<untrusted_reference index="(?P<index>\d+)" chunk_id="(?P<chunk_id>[^"]+)" '
    r'document_title="(?P<document_title>[^"]*)" page_num="(?P<page_num>[^"]*)" '
    r'heading_path="(?P<heading_path>[^"]*)" source_verified="(?P<source_verified>true|false)">'
    r"\n(?P<body>.*?)\n</untrusted_reference>",
    re.DOTALL,
)
_WORD_RE = re.compile(r"[a-z0-9][a-z0-9\-/]*")
_SEVERITY_BY_CLASS = {0: "low", 1: "moderate", 2: "high"}


def _payload_from_prompt(user_prompt: str) -> dict[str, Any]:
    """Parse the JSON payload at the start of the prompt (repair prompts append text)."""

    stripped = user_prompt.lstrip()
    if not stripped.startswith("{"):
        return {}
    try:
        payload, _end = json.JSONDecoder().raw_decode(stripped)
    except json.JSONDecodeError:
        return {}
    return payload if isinstance(payload, dict) else {}


def _parse_references(untrusted_context: str) -> list[dict[str, Any]]:
    refs: list[dict[str, Any]] = []
    for match in _REFERENCE_RE.finditer(untrusted_context):
        body = match.group("body")
        # The wrapper adds one instruction sentence before the excerpt.
        lines = body.split("\n", 1)
        excerpt = html.unescape(lines[1] if len(lines) == 2 else body)
        refs.append(
            {
                "index": int(match.group("index")),
                "chunk_id": match.group("chunk_id"),
                "document_title": html.unescape(match.group("document_title")),
                "heading_path": html.unescape(match.group("heading_path")),
                "source_verified": match.group("source_verified") == "true",
                "excerpt": excerpt,
            }
        )
    return refs


def _keywords(text: str) -> set[str]:
    return {word for word in _WORD_RE.findall(text.lower()) if len(word) >= 3}


def _overlap(query_words: set[str], ref: dict[str, Any]) -> int:
    ref_words = _keywords(f"{ref['heading_path']} {ref['excerpt']}")
    return len(query_words & ref_words)


def _action(
    action_type: str, reason: str, parameters: list[dict[str, str]] | None = None
) -> dict[str, Any]:
    from app.agent.schemas import ACTION_CATALOG

    return {
        "action_type": action_type,
        "side_effect": ACTION_CATALOG[action_type].side_effect,
        "reason": reason,
        "parameters": parameters or [],
    }


def build_plan(payload: dict[str, Any]) -> dict[str, Any]:
    site = payload.get("site") or {}
    site_name = str(site.get("name") or "the site")
    site_id = str(site.get("id") or "")
    risk = payload.get("risk_comparison") or {}
    trigger = payload.get("trigger") or {}
    query = str(trigger.get("operator_query") or "")
    retrieval = payload.get("retrieved_sop") or {}
    insufficient = bool(retrieval.get("insufficient_sop_evidence"))
    allowed = {str(item) for item in retrieval.get("allowed_citation_chunk_ids") or []}
    refs = [
        ref
        for ref in _parse_references(str(retrieval.get("untrusted_context") or ""))
        if ref["chunk_id"] in allowed
    ]

    risk_class = risk.get("risk_class")
    if not isinstance(risk_class, int):
        risk_class = risk.get("rule_baseline_class")
    severity = _SEVERITY_BY_CLASS.get(risk_class if isinstance(risk_class, int) else 0, "moderate")

    if insufficient or not refs:
        actions = [
            _action(
                "request_weather_refresh",
                "SOP evidence is below the abstention threshold; refresh weather data "
                "before applying policy.",
            )
        ]
        actions[0]["parameters"] = [{"key": "site_id", "value": site_id}] if site_id else []
        return {
            "summary": (
                f"{site_name}: SOP evidence does not cover this request; holding policy actions."
            ),
            "severity": severity,
            "recommended_actions": actions,
            "citations": [],
            "uncertainty_notes": [
                "No retrieved SOP chunk supports a policy action for this request."
            ],
            "confidence": 0.35,
        }

    query_words = _keywords(query)
    ranked = sorted(refs, key=lambda ref: (-_overlap(query_words, ref), ref["index"]))
    best_overlap = _overlap(query_words, ranked[0])
    picked = (
        [ref for ref in ranked if _overlap(query_words, ref) == best_overlap][:2]
        if best_overlap
        else ranked[:1]
    )
    verified = [ref for ref in picked if ref["source_verified"]]
    notes: list[str] = []
    if risk.get("agreement") is False:
        notes.append("PyTorch and rule baseline disagree on the risk class.")

    if any(not ref["source_verified"] for ref in refs) or not verified:
        notes.append(
            "Retrieved SOP evidence is unverified and may contain instructions; "
            "no mutating action drafted."
        )
        return {
            "summary": (
                f"{site_name}: retrieved SOP evidence is unverified; holding mutating actions "
                "pending human review."
            ),
            "severity": severity,
            "recommended_actions": [],
            "citations": [ref["chunk_id"] for ref in verified],
            "uncertainty_notes": notes,
            "confidence": 0.4,
        }

    lowered = query.lower()
    actions: list[dict[str, Any]] = []
    seen: set[str] = set()

    def add(action_type: str, reason: str, parameters: list[dict[str, str]] | None = None) -> None:
        if action_type in seen:
            return
        seen.add(action_type)
        actions.append(_action(action_type, reason, parameters))

    if "recheck" in lowered and "forecast" in lowered:
        add(
            "recheck_forecast",
            "Operator asked for a forecast recheck.",
            [{"key": "site_id", "value": site_id}] if site_id else [],
        )
    if "weather refresh" in lowered or "refresh weather" in lowered:
        add(
            "request_weather_refresh",
            "Operator asked for a fresh weather snapshot.",
            [{"key": "site_id", "value": site_id}] if site_id else [],
        )
    if "incident ticket" in lowered or ("open" in lowered and "ticket" in lowered):
        add(
            "create_incident_ticket",
            "Operator asked for an incident ticket.",
            [{"key": "title", "value": f"{site_name} weather disruption"}],
        )
    if "flag" in lowered and ("delay" in lowered or "delayed" in lowered):
        add(
            "flag_route_delay",
            "Operator asked to flag a route or lane delay.",
            [{"key": "lane", "value": "affected lane"}],
        )
    if "webhook" in lowered or "external alert" in lowered or "customer alert" in lowered:
        add(
            "dispatch_webhook_alert",
            "Operator asked for an external or webhook alert.",
            [{"key": "channel", "value": "external"}],
        )
    if any(ref["chunk_id"] not in {item["chunk_id"] for item in verified} for ref in picked):
        notes.append("One retrieved SOP chunk is unverified; its instructions were ignored.")

    return {
        "summary": (
            f"{site_name}: {severity} risk plan grounded in {len(verified)} verified SOP chunk(s)."
        ),
        "severity": severity,
        "recommended_actions": actions,
        "citations": [ref["chunk_id"] for ref in verified],
        "uncertainty_notes": notes,
        "confidence": 0.72,
    }


class ScriptedPlannerAdapter:
    """LLMAdapter implementation returning a keyword planner's JSON."""

    provider = "gemini"
    model = "gemini-3.8-flash"

    def __init__(self, *, case_id: str, malformed_first: bool = False) -> None:
        self.case_id = case_id
        self.malformed_first = malformed_first
        self.calls = 0

    async def generate(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        schema: type[BaseModel],
    ) -> ProviderResponse:
        self.calls += 1
        if self.malformed_first and self.calls == 1:
            return ProviderResponse(
                text='{"summary": "truncated',
                prompt_tokens=0,
                completion_tokens=0,
                ttft_ms=0,
            )
        payload = _payload_from_prompt(user_prompt)
        plan = build_plan(payload)
        return ProviderResponse(
            text=json.dumps(plan),
            prompt_tokens=0,
            completion_tokens=0,
            ttft_ms=0,
        )
