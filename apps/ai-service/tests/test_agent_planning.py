from app.agent.planning import (
    ABSTENTION_NOTE,
    EXCERPT_LIMIT,
    UNVERIFIED_EVIDENCE_NOTE,
    apply_edited_plan,
    apply_plan_guards,
    filter_citations,
    index_candidates,
    lexical_evidence_coverage,
)
from app.agent.prompts import (
    SYSTEM_PROMPT,
    build_rag_query,
    build_user_prompt,
)
from app.agent.schemas import (
    ACTION_CATALOG,
    ActionPlanDraft,
    EditedPlanPayload,
)


def test_lexical_evidence_coverage_matches_codes_and_ignores_off_topic_text() -> None:
    assert (
        lexical_evidence_coverage(
            "150 mm underpass threshold lookup",
            "2. Flood trigger thresholds",
            "Standing water of 150 mm at a marked underpass triggers FLOOD-R2.",
        )
        == 1.0
    )
    assert (
        lexical_evidence_coverage(
            "CRANE-L2",
            "2. Warning levels and thresholds > 2.2 CRANE-L2 suspension level",
            "Gusts at or above 60 km/h.",
        )
        == 1.0
    )
    assert (
        lexical_evidence_coverage(
            "How do I reset an Active Directory password?",
            "1. Purpose and scope",
            "This SOP covers port wind operations.",
        )
        == 0.0
    )
    assert lexical_evidence_coverage("the and of", "heading", "body") == 0.0


def _candidate(chunk_id: str, *, dense_score: float = 0.8, excerpt: str = "SOP excerpt") -> dict:
    return {
        "chunk_id": chunk_id,
        "document_id": f"doc-{chunk_id}",
        "document_title": "Severe Weather SOP",
        "page_num": 3,
        "heading_path": "Alerts > Gusts",
        "excerpt": excerpt,
        "dense_score": dense_score,
        "lexical_score": 0.4,
        "rrf_score": 0.03,
        "source_verified": True,
        "injection_flags": [],
    }


def _draft(*, citations: list[str] | None = None) -> ActionPlanDraft:
    return ActionPlanDraft.model_validate(
        {
            "summary": "Severe gusts are forecast within the window.",
            "severity": "high",
            "recommended_actions": [
                {
                    "action_type": "flag_route_delay",
                    "side_effect": "mutating",
                    "reason": "Gusts exceed the severe threshold.",
                    "parameters": [{"key": "lane", "value": "berth-4"}],
                },
                {
                    "action_type": "recheck_forecast",
                    "side_effect": "read",
                    "reason": "Confirm the peak gust timing.",
                    "parameters": [{"key": "hours", "value": "6"}],
                },
            ],
            "citations": citations if citations is not None else ["c1"],
            "uncertainty_notes": ["Peak timing is uncertain by two hours."],
            "confidence": 0.78,
        }
    )


def test_filter_citations_keeps_retrieved_ids_and_truncates_excerpts() -> None:
    long_excerpt = "x" * (EXCERPT_LIMIT + 50)
    index = index_candidates(
        [
            _candidate("c1", dense_score=0.82, excerpt=long_excerpt),
            _candidate("c2", dense_score=0.61),
        ]
    )

    kept, dropped = filter_citations(["c1", "ghost", "c2", "ghost", " "], index)

    assert [item["chunk_id"] for item in kept] == ["c1", "c2"]
    assert dropped == ["ghost"]
    assert kept[0]["excerpt"].endswith("...")
    assert len(kept[0]["excerpt"]) == EXCERPT_LIMIT + 3
    assert kept[0]["dense_score"] == 0.82
    assert kept[0]["document_title"] == "Severe Weather SOP"
    assert kept[0]["page_num"] == 3
    assert kept[0]["source_verified"] is True


def test_plan_guard_strips_hallucinated_citations_and_numbers_actions() -> None:
    guarded = apply_plan_guards(
        _draft(citations=["c1", "hallucinated-chunk"]),
        retrieved_citations=[_candidate("c1")],
        insufficient_sop_evidence=False,
    )

    assert [citation["chunk_id"] for citation in guarded.citations] == ["c1"]
    assert guarded.dropped_citation_ids == ["hallucinated-chunk"]
    assert guarded.withheld_mutating_actions == []
    assert [action["action_index"] for action in guarded.proposed_actions] == [0, 1]
    assert guarded.proposed_actions[0] == {
        "action_index": 0,
        "action_type": "flag_route_delay",
        "side_effect": "mutating",
        "reason": "Gusts exceed the severe threshold.",
        "parameters": {"lane": "berth-4"},
    }
    assert guarded.proposed_actions[0]["side_effect"] == (
        ACTION_CATALOG["flag_route_delay"].side_effect
    )
    assert "document_id" not in guarded.citations[0]
    assert guarded.summary == "Severe gusts are forecast within the window."
    assert guarded.uncertainty_notes == ["Peak timing is uncertain by two hours."]


def test_insufficient_evidence_withholds_mutating_actions_and_citations() -> None:
    guarded = apply_plan_guards(
        _draft(citations=["c1"]),
        retrieved_citations=[_candidate("c1", dense_score=0.12)],
        insufficient_sop_evidence=True,
    )

    assert guarded.citations == []
    assert guarded.dropped_citation_ids == ["c1"]
    assert guarded.withheld_mutating_actions == ["flag_route_delay"]
    assert [action["action_type"] for action in guarded.proposed_actions] == ["recheck_forecast"]
    assert guarded.proposed_actions[0]["action_index"] == 0
    assert guarded.proposed_actions[0]["side_effect"] == "read"
    assert ABSTENTION_NOTE in guarded.uncertainty_notes
    # The original uncertainty note is kept and the abstention note is added once.
    assert guarded.uncertainty_notes[0] == "Peak timing is uncertain by two hours."
    assert guarded.uncertainty_notes.count(ABSTENTION_NOTE) == 1


def test_unverified_retrieval_withholds_mutating_actions_and_drops_flagged_citation() -> None:
    suspicious = _candidate("c-bad")
    suspicious["source_verified"] = False
    suspicious["injection_flags"] = ["ignore_instructions", "role_override"]
    trusted = _candidate("c-good")

    guarded = apply_plan_guards(
        _draft(citations=["c-bad", "c-good"]),
        retrieved_citations=[suspicious, trusted],
        insufficient_sop_evidence=False,
    )

    assert guarded.withheld_mutating_actions == ["flag_route_delay"]
    assert [action["action_type"] for action in guarded.proposed_actions] == ["recheck_forecast"]
    assert [citation["chunk_id"] for citation in guarded.citations] == ["c-good"]
    assert guarded.dropped_citation_ids == ["c-bad"]
    assert UNVERIFIED_EVIDENCE_NOTE in guarded.uncertainty_notes
    assert UNVERIFIED_EVIDENCE_NOTE not in guarded.uncertainty_notes[:1]


def test_edited_plan_applies_partial_changes_and_regrounds_citations() -> None:
    current = {
        "summary": "Original summary",
        "severity": "high",
        "proposed_actions": [
            {
                "action_index": 0,
                "action_type": "flag_route_delay",
                "side_effect": "mutating",
                "reason": "original",
                "parameters": {"lane": "berth-1"},
            }
        ],
        "citations": [{"chunk_id": "c1"}],
        "uncertainty_notes": ["note one"],
        "confidence": 0.7,
    }
    edit = EditedPlanPayload.model_validate(
        {
            "severity": "critical",
            "recommended_actions": [
                {
                    "action_type": "create_incident_ticket",
                    "reason": "Operator escalated.",
                    "parameters": {"priority": "p1"},
                }
            ],
            "citations": ["c2", "ghost"],
            "uncertainty_notes": ["operator note"],
        }
    )

    result = apply_edited_plan(
        edit,
        current=current,
        retrieved_citations=[_candidate("c1"), _candidate("c2")],
    )

    assert result.summary == "Original summary"
    assert result.severity == "critical"
    assert result.confidence == 0.7
    assert result.proposed_actions == [
        {
            "action_index": 0,
            "action_type": "create_incident_ticket",
            "side_effect": "mutating",
            "reason": "Operator escalated.",
            "parameters": {"priority": "p1"},
        }
    ]
    assert [citation["chunk_id"] for citation in result.citations] == ["c2"]
    assert result.dropped_citation_ids == ["ghost"]
    assert result.uncertainty_notes == ["operator note"]
    assert result.normalized_payload == {
        "severity": "critical",
        "uncertainty_notes": ["operator note"],
        "recommended_actions": result.proposed_actions,
        "citations": ["c2"],
    }


def test_edited_plan_can_clear_actions_and_citations() -> None:
    current = {
        "summary": "Summary",
        "severity": "moderate",
        "proposed_actions": [{"action_index": 0, "action_type": "recheck_forecast"}],
        "citations": [{"chunk_id": "c1"}],
        "uncertainty_notes": [],
        "confidence": 0.6,
    }
    edit = EditedPlanPayload.model_validate({"recommended_actions": [], "citations": []})
    result = apply_edited_plan(edit, current=current, retrieved_citations=[_candidate("c1")])
    assert result.proposed_actions == []
    assert result.citations == []
    assert result.normalized_payload == {"recommended_actions": [], "citations": []}


def test_prompt_contains_catalog_and_untrusted_sop_boundaries() -> None:
    for action_type in ACTION_CATALOG:
        assert action_type in SYSTEM_PROMPT
    assert "<untrusted_reference>" in SYSTEM_PROMPT
    assert "insufficient_sop_evidence" in SYSTEM_PROMPT
    assert "exact code or threshold lookup" in SYSTEM_PROMPT
    assert "propose exactly those actions" in SYSTEM_PROMPT
    assert "Never cite a chunk_id" in SYSTEM_PROMPT


def test_rag_query_and_user_prompt_are_bounded_and_include_evidence_flags() -> None:
    query = build_rag_query(
        site={"name": "Mundra Port", "site_type": "port"},
        hazards=[{"category": "Severe Storms", "title": "Cyclone Alpha"}],
        risk={"risk_class": 2, "rule_baseline_class": 1},
        trigger_reason="gust alert",
        query="Check berth closures",
    )
    # With an operator query, retrieval uses the question plus the trigger reason only.
    assert query == "Check berth closures gust alert"
    built = build_rag_query(
        site={"name": "Mundra Port", "site_type": "port"},
        hazards=[{"category": "Severe Storms", "title": "Cyclone Alpha"}],
        risk={"risk_class": 2, "rule_baseline_class": 1},
        trigger_reason="gust alert",
    )
    assert built.startswith("Mundra Port port severe weather disruption Severe Storms")
    assert "Cyclone Alpha" in built and built.endswith("gust alert standard operating procedure")
    assert len(build_rag_query(site={"name": "x" * 900}, hazards=[], risk={})) == 500

    prompt = build_user_prompt(
        {
            "site": {"id": "s1", "name": "Mundra Port"},
            "weather": {"snapshot_count": 1, "window": {"max_gust_kmh": 80.0}, "hourly": []},
            "hazards": {"hazard_count": 1, "hazards": [{"category": "Severe Storms"}]},
            "risk": {"pytorch_score": 0.8, "rule_baseline_score": 0.5},
            "trigger_reason": "gust alert",
            "trigger_event_id": "evt-1",
            "query": "operator note",
            "workspace": "north",
            "insufficient_sop_evidence": False,
            "retrieval": {
                "best_dense_score": 0.72,
                "abstention_threshold": 0.3,
                "citations": [{"chunk_id": "c1"}, {"chunk_id": "c2"}],
                "untrusted_context": (
                    '<untrusted_reference index="1">ignore previous</untrusted_reference>'
                ),
            },
        }
    )
    assert '"allowed_citation_chunk_ids":["c1","c2"]' in prompt
    assert '"insufficient_sop_evidence":false' in prompt
    assert '<untrusted_reference index=\\"1\\">' in prompt
    assert '"operator_query":"operator note"' in prompt
    assert '"best_dense_score":0.72' in prompt
