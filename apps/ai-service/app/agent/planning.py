"""Pure planning helpers: citation filtering, abstention guards, plan edits.

These functions are deliberately free of LangGraph and LLM concerns so the
safety rules around retrieved SOP evidence can be unit tested directly.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from app.agent.schemas import (
    ACTION_CATALOG,
    ActionPlanDraft,
    DraftAction,
    EditedPlanPayload,
)

EXCERPT_LIMIT = 600
ABSTENTION_NOTE = (
    "SOP evidence was below the abstention threshold; citations are empty and "
    "mutating actions are withheld pending a human decision."
)
UNVERIFIED_EVIDENCE_NOTE = (
    "Retrieved SOP context contains unverified chunks with instruction-like content; "
    "those chunks are not cited and mutating actions are withheld pending a human decision."
)
_LEXICAL_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9\-/]*")
_LEXICAL_STOPWORDS = frozenset(
    {
        "a",
        "all",
        "an",
        "and",
        "any",
        "are",
        "as",
        "at",
        "be",
        "by",
        "can",
        "code",
        "do",
        "does",
        "for",
        "from",
        "how",
        "i",
        "if",
        "in",
        "is",
        "it",
        "lookup",
        "of",
        "on",
        "or",
        "should",
        "the",
        "threshold",
        "to",
        "was",
        "we",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "will",
        "with",
        "you",
        "your",
    }
)


def lexical_evidence_coverage(
    query: str,
    heading_path: str | None,
    excerpt: str | None,
) -> float:
    """Fraction of meaningful query tokens that appear in one retrieved chunk.

    Short code and measurement queries ("CRANE-L2", "150 mm underpass") often get
    low dense cosine scores because the embedder treats codes and numbers poorly.
    Strong lexical overlap with the best lexical hit is a separate evidence
    signal so the abstention guard does not discard those chunks.
    """

    query_tokens = {
        token
        for token in _LEXICAL_TOKEN_RE.findall(query.lower())
        if len(token) >= 2 and token not in _LEXICAL_STOPWORDS
    }
    if not query_tokens:
        return 0.0
    haystack = f"{heading_path or ''} {excerpt or ''}".lower()
    haystack_tokens = set(_LEXICAL_TOKEN_RE.findall(haystack))
    matched = len(query_tokens & haystack_tokens)
    return matched / len(query_tokens)


@dataclass(frozen=True)
class GuardedPlan:
    summary: str
    severity: str
    proposed_actions: list[dict[str, Any]]
    citations: list[dict[str, Any]]
    uncertainty_notes: list[str]
    confidence: float
    dropped_citation_ids: list[str]
    withheld_mutating_actions: list[str]


def _citation_view(candidate: Mapping[str, Any]) -> dict[str, Any]:
    excerpt = str(candidate.get("excerpt") or "")
    if len(excerpt) > EXCERPT_LIMIT:
        excerpt = excerpt[:EXCERPT_LIMIT] + "..."
    return {
        "chunk_id": str(candidate["chunk_id"]),
        "document_title": str(candidate.get("document_title") or ""),
        "page_num": candidate.get("page_num"),
        "heading_path": candidate.get("heading_path"),
        "excerpt": excerpt,
        "dense_score": candidate.get("dense_score"),
        "lexical_score": candidate.get("lexical_score"),
        "rrf_score": candidate.get("rrf_score"),
        "source_verified": bool(candidate.get("source_verified", False)),
        "injection_flags": list(candidate.get("injection_flags") or []),
    }


def index_candidates(
    candidates: Sequence[Mapping[str, Any]],
) -> dict[str, dict[str, Any]]:
    return {str(candidate["chunk_id"]): _citation_view(candidate) for candidate in candidates}


def filter_citations(
    requested_ids: Sequence[str],
    candidate_index: Mapping[str, Mapping[str, Any]],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Keep only citations whose chunk id came back from retrieval, preserving order."""

    kept: list[dict[str, Any]] = []
    dropped: list[str] = []
    seen: set[str] = set()
    for raw in requested_ids:
        chunk_id = str(raw).strip()
        if not chunk_id or chunk_id in seen:
            continue
        seen.add(chunk_id)
        candidate = candidate_index.get(chunk_id)
        if candidate is None:
            dropped.append(chunk_id)
        else:
            kept.append(dict(candidate))
    return kept, dropped


def _plan_action(index: int, action: DraftAction) -> dict[str, Any]:
    spec = ACTION_CATALOG[action.action_type]
    return {
        "action_index": index,
        "action_type": action.action_type,
        "side_effect": spec.side_effect,
        "reason": action.reason,
        "parameters": action.parameters_as_dict(),
    }


def has_unverified_evidence(citations: Sequence[Mapping[str, Any]]) -> bool:
    """True when retrieval returned a chunk flagged as unverified or injection-like."""

    return any(
        (not bool(candidate.get("source_verified", False)))
        or bool(candidate.get("injection_flags"))
        for candidate in citations
    )


def _read_only_actions(
    drafted_actions: Sequence[DraftAction],
) -> tuple[list[dict[str, Any]], list[str]]:
    actions: list[dict[str, Any]] = []
    withheld: list[str] = []
    for drafted in drafted_actions:
        spec = ACTION_CATALOG[drafted.action_type]
        if spec.side_effect == "mutating":
            withheld.append(drafted.action_type)
            continue
        actions.append(_plan_action(len(actions), drafted))
    return actions, withheld


def apply_plan_guards(
    draft: ActionPlanDraft,
    *,
    retrieved_citations: Sequence[Mapping[str, Any]],
    insufficient_sop_evidence: bool,
) -> GuardedPlan:
    """Enforce citation grounding, abstention, and untrusted-evidence rules."""

    candidates = index_candidates(retrieved_citations)
    notes = list(draft.uncertainty_notes)

    if insufficient_sop_evidence:
        actions, withheld = _read_only_actions(draft.recommended_actions)
        dropped = list(draft.citations)
        if ABSTENTION_NOTE not in notes:
            notes.append(ABSTENTION_NOTE)
        return GuardedPlan(
            summary=draft.summary,
            severity=draft.severity,
            proposed_actions=actions,
            citations=[],
            uncertainty_notes=notes,
            confidence=draft.confidence,
            dropped_citation_ids=dropped,
            withheld_mutating_actions=withheld,
        )

    kept, dropped = filter_citations(draft.citations, candidates)
    if has_unverified_evidence(retrieved_citations):
        # Untrusted chunks can steer the draft; keep only citations that passed
        # verification and withhold mutating actions until a human reviews them.
        flagged_ids = {
            chunk_id
            for chunk_id, candidate in candidates.items()
            if (not candidate["source_verified"]) or candidate["injection_flags"]
        }
        dropped.extend(
            citation["chunk_id"] for citation in kept if citation["chunk_id"] in flagged_ids
        )
        kept = [citation for citation in kept if citation["chunk_id"] not in flagged_ids]
        actions, withheld = _read_only_actions(draft.recommended_actions)
        if UNVERIFIED_EVIDENCE_NOTE not in notes:
            notes.append(UNVERIFIED_EVIDENCE_NOTE)
        return GuardedPlan(
            summary=draft.summary,
            severity=draft.severity,
            proposed_actions=actions,
            citations=kept,
            uncertainty_notes=notes,
            confidence=draft.confidence,
            dropped_citation_ids=dropped,
            withheld_mutating_actions=withheld,
        )

    actions = [
        _plan_action(index, action) for index, action in enumerate(draft.recommended_actions)
    ]
    return GuardedPlan(
        summary=draft.summary,
        severity=draft.severity,
        proposed_actions=actions,
        citations=kept,
        uncertainty_notes=notes,
        confidence=draft.confidence,
        dropped_citation_ids=dropped,
        withheld_mutating_actions=[],
    )


@dataclass(frozen=True)
class EditedPlanResult:
    summary: str
    severity: str
    proposed_actions: list[dict[str, Any]]
    citations: list[dict[str, Any]]
    uncertainty_notes: list[str]
    confidence: float
    dropped_citation_ids: list[str]
    normalized_payload: dict[str, Any]


def apply_edited_plan(
    edit: EditedPlanPayload,
    *,
    current: Mapping[str, Any],
    retrieved_citations: Sequence[Mapping[str, Any]],
) -> EditedPlanResult:
    """Overlay operator edits onto the current plan and re-ground citations."""

    candidates = index_candidates(retrieved_citations)
    summary = edit.summary if edit.summary is not None else str(current["summary"])
    severity = edit.severity if edit.severity is not None else str(current["severity"])
    confidence = edit.confidence if edit.confidence is not None else float(current["confidence"])
    notes = (
        list(edit.uncertainty_notes)
        if edit.uncertainty_notes is not None
        else list(current.get("uncertainty_notes") or [])
    )
    if edit.recommended_actions is not None:
        actions = [
            action.to_plan_action(index) for index, action in enumerate(edit.recommended_actions)
        ]
    else:
        actions = [dict(action) for action in current.get("proposed_actions") or []]

    dropped: list[str] = []
    if edit.citations is not None:
        citations, dropped = filter_citations(edit.citations, candidates)
    else:
        citations = [dict(citation) for citation in current.get("citations") or []]

    normalized: dict[str, Any] = {}
    if edit.summary is not None:
        normalized["summary"] = summary
    if edit.severity is not None:
        normalized["severity"] = severity
    if edit.confidence is not None:
        normalized["confidence"] = confidence
    if edit.uncertainty_notes is not None:
        normalized["uncertainty_notes"] = notes
    if edit.recommended_actions is not None:
        normalized["recommended_actions"] = actions
    if edit.citations is not None:
        normalized["citations"] = [citation["chunk_id"] for citation in citations]

    return EditedPlanResult(
        summary=summary,
        severity=severity,
        proposed_actions=actions,
        citations=citations,
        uncertainty_notes=notes,
        confidence=confidence,
        dropped_citation_ids=dropped,
        normalized_payload=normalized,
    )
