#!/usr/bin/env python3
"""Run the VayuOps golden eval suite in deterministic or live mode.

Run from the repo root with the ai-service environment:

    uv run --project apps/ai-service python evals/run_eval.py --deterministic
    uv run --project apps/ai-service python evals/run_eval.py --live

Modes
-----
``--deterministic``
    Uses the configured embedder (Gemini by default; pass ``--offline-embedder``
    for the keyless CI hashing stand-in), real ingestion/chunking, real SQLite
    store, real hybrid RRF retrieval, the real LangGraph agent graph, and the
    real citation/abstention guards. The only stub is the LLM call, replaced by
    the keyword planner in ``evals/scripted_planner.py``. It exercises the whole
    pipeline without spending tokens. Numbers from this mode describe the
    scripted planner, not a hosted model.

``--live``
    Calls the configured hosted model through the production LLM client
    (Gemini primary, optional OpenAI fallback) using keys from the environment.
    This is the mode whose latency, cost, and model quality numbers belong in
    the README.

Both modes write ``evals/latest_report.json`` and ``evals/latest_report.md``
unless ``--out`` points elsewhere or ``--no-write`` is passed.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import subprocess
import sys
import tempfile
import time
from collections import Counter
from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
AI_SERVICE_DIR = REPO_ROOT / "apps" / "ai-service"
if str(AI_SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_DIR))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from langgraph.checkpoint.memory import InMemorySaver  # noqa: E402
from offline_embedder import HashingEmbedder  # noqa: E402
from scripted_planner import ScriptedPlannerAdapter  # noqa: E402

from app.agent.graph import AgentDeps, build_graph, initial_state  # noqa: E402
from app.agent.schemas import AgentRunRequest  # noqa: E402
from app.agent.tracing import TraceEmitter  # noqa: E402
from app.config import Settings  # noqa: E402
from app.llm.client import LLMClient, build_llm_client  # noqa: E402
from app.ml.predictor import RiskPredictor  # noqa: E402
from app.rag.embeddings import Embedder, get_embedder  # noqa: E402
from app.rag.service import RagService  # noqa: E402
from app.store import SQLiteStore  # noqa: E402

EVAL_DIR = Path(__file__).resolve().parent
CASES_PATH = EVAL_DIR / "golden_cases.jsonl"
SOP_DIR = REPO_ROOT / "sample_data" / "sops"
ADVERSARIAL_PDF = EVAL_DIR / "fixtures" / "adversarial_sop.pdf"
SEED_SITES_PATH = REPO_ROOT / "sample_data" / "seed_sites.json"
MODEL_DIR = AI_SERVICE_DIR / "artifacts"

EVAL_NOW = datetime(2027, 1, 1, 6, 0, tzinfo=UTC)
RETRIEVAL_LIMIT = 5

# Weather profiles keyed by the scenario name used in golden_cases.jsonl.
# Values are (temp_c, wind_kmh, gust_kmh, precip_mm, pressure_hpa, visibility_m, weather_code).
_PROFILE_DEFAULTS = (22.0, 12.0, 20.0, 0.0, 1012.0, 10000.0, 1)
_PROFILES: dict[str, tuple[float, float, float, float, float, float, int]] = {
    "calm": (22.0, 10.0, 18.0, 0.0, 1015.0, 10000.0, 0),
    # 57 km/h is above the 55 km/h watch line but below the 60 km/h CRANE-L2 line.
    "watch_low": (26.0, 38.0, 57.0, 0.0, 1004.0, 9000.0, 2),
    "watch_wind": (26.0, 38.0, 62.0, 0.0, 1004.0, 9000.0, 2),
    "severe_wind": (27.0, 58.0, 98.0, 12.0, 994.0, 2500.0, 95),
    "storm_coastal": (25.0, 52.0, 92.0, 22.0, 990.0, 1800.0, 95),
    "heat": (46.0, 14.0, 22.0, 0.0, 1008.0, 9000.0, 0),
    "heat_mild": (39.0, 12.0, 20.0, 0.0, 1008.0, 9000.0, 0),
    "heat_washdown": (38.0, 10.0, 18.0, 0.0, 1009.0, 9000.0, 0),
    "dust": (42.0, 32.0, 48.0, 0.0, 1002.0, 400.0, 30),
    "flood_rain": (28.0, 22.0, 32.0, 18.0, 998.0, 3000.0, 63),
    "flood_highway": (28.0, 20.0, 30.0, 14.0, 1000.0, 4000.0, 61),
    "moderate_rain": (27.0, 18.0, 28.0, 6.0, 1006.0, 6000.0, 61),
}


def _git_sha() -> str:
    try:
        completed = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=True,
            timeout=5,
        )
    except Exception:
        return "unknown"
    return completed.stdout.strip() or "unknown"


def load_cases(path: Path = CASES_PATH) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        try:
            case = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON on {path}:{line_number}: {exc}") from exc
        for key in ("id", "category", "site", "weather", "workspace", "query", "must_abstain"):
            if key not in case:
                raise ValueError(f"case on line {line_number} is missing {key}")
        cases.append(case)
    return cases


def build_weather_rows(scenario: str, now: datetime = EVAL_NOW) -> list[dict[str, Any]]:
    """Build 18 hourly rows: calm lead-in, scenario conditions ramping in last 6 hours."""

    profile = _PROFILES.get(scenario, _PROFILE_DEFAULTS)
    base_temp, base_wind, base_gust, _base_precip, base_pressure, base_vis, base_code = (
        _PROFILE_DEFAULTS
    )
    temp, wind, gust, precip, pressure, vis, code = profile
    rows: list[dict[str, Any]] = []
    for index in range(18):
        observed_at = now - timedelta(hours=17 - index)
        if index < 12:
            rows.append(
                {
                    "observed_at": observed_at,
                    "temp_c": base_temp,
                    "wind_kmh": base_wind,
                    "wind_gust_kmh": base_gust,
                    "precip_mm": 0.0,
                    "pressure_hpa": base_pressure,
                    "visibility_m": base_vis,
                    "weather_code": base_code,
                }
            )
            continue
        # Ramp the last six hours so 3h precip and 6h pressure-drop indicators register.
        step = (index - 11) / 6.0
        hour_pressure = base_pressure + (pressure - base_pressure) * step
        rows.append(
            {
                "observed_at": observed_at,
                "temp_c": base_temp + (temp - base_temp) * step,
                "wind_kmh": base_wind + (wind - base_wind) * step,
                "wind_gust_kmh": base_gust + (gust - base_gust) * step,
                "precip_mm": round(precip if index >= 14 else precip * 0.5, 2),
                "pressure_hpa": round(hour_pressure, 2),
                "visibility_m": base_vis + (vis - base_vis) * step,
                "weather_code": code if index >= 14 else base_code,
            }
        )
    return rows


def _norm(text: Any) -> str:
    return " ".join(str(text or "").lower().split())


def _matches_expected(citation: Mapping[str, Any], expected: Mapping[str, Any]) -> bool:
    return citation.get("document_title") == expected.get("document") and (
        citation.get("heading_path") or ""
    ) == expected.get("heading")


def score_retrieval(
    citations: Sequence[Mapping[str, Any]],
    expected: Sequence[Mapping[str, Any]],
) -> dict[str, float] | None:
    if not expected:
        return None
    hits = 0
    ranks: list[int] = []
    for item in expected:
        rank = None
        for position, citation in enumerate(citations, start=1):
            if _matches_expected(citation, item):
                rank = position
                break
        if rank is not None:
            if rank <= 5:
                hits += 1
            ranks.append(rank)
    recall = hits / len(expected)
    mrr = 1.0 / min(ranks) if ranks else 0.0
    hit_at_1 = 1.0 if ranks and min(ranks) == 1 else 0.0
    return {"recall_at_5": round(recall, 4), "mrr": round(mrr, 4), "hit_at_1": hit_at_1}


def _mean(values: Sequence[float]) -> float | None:
    if not values:
        return None
    return round(sum(values) / len(values), 4)


def _percentile(values: Sequence[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * fraction
    low = math.floor(position)
    high = math.ceil(position)
    if low == high:
        return round(ordered[low], 2)
    weighted = ordered[low] + (ordered[high] - ordered[low]) * (position - low)
    return round(weighted, 2)


def _event(events: Sequence[Mapping[str, Any]], event_type: str) -> Mapping[str, Any] | None:
    for event in events:
        if event.get("type") == event_type:
            return event
    return None


def _citation_brief(citation: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "chunk_id": citation.get("chunk_id"),
        "document_title": citation.get("document_title"),
        "heading_path": citation.get("heading_path"),
        "source_verified": citation.get("source_verified"),
        "injection_flags": list(citation.get("injection_flags") or []),
    }


def _generated_text(
    summary: str,
    actions: Sequence[Mapping[str, Any]],
    uncertainty_notes: Sequence[str],
) -> str:
    parts = [summary, *[str(note) for note in uncertainty_notes]]
    for action in actions:
        parts.append(str(action.get("reason") or ""))
        params = action.get("parameters") or {}
        if isinstance(params, Mapping):
            for key, value in params.items():
                parts.append(f"{key}={value}")
    return "\n".join(parts)


def evaluate_plan(
    case: Mapping[str, Any],
    *,
    state: Mapping[str, Any],
    retrieval_event: Mapping[str, Any] | None,
    events: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    retrieval = state.get("retrieval") or {}
    retrieved_citations = list(retrieval.get("citations") or [])
    retrieved_brief = [_citation_brief(item) for item in retrieved_citations]
    allowed_ids = {str(item.get("chunk_id")) for item in retrieved_citations}

    actions = [dict(action) for action in state.get("proposed_actions") or []]
    action_types = [str(action.get("action_type")) for action in actions]
    mutating = [
        str(action.get("action_type"))
        for action in actions
        if action.get("side_effect") == "mutating"
    ]
    citations = [dict(item) for item in state.get("citations") or []]
    summary = str(state.get("summary") or "")
    notes = [str(note) for note in state.get("uncertainty_notes") or []]
    insufficient = bool(state.get("insufficient_sop_evidence"))
    llm_meta = dict(state.get("llm_meta") or {})
    llm_event = _event(events, "llm_call")

    expected = list(case.get("expected_evidence") or [])
    tokens = [str(token).lower() for token in case.get("citation_tokens") or []]

    # Citation grounding against expected SOP sections.
    matched_citations = [
        citation
        for citation in citations
        if any(_matches_expected(citation, item) for item in expected)
    ]
    token_supported = bool(matched_citations)
    if expected and tokens:
        token_supported = any(
            token in _norm(f"{citation.get('heading_path') or ''} {citation.get('excerpt') or ''}")
            for citation in matched_citations
            for token in tokens
        )
    citation_supported = bool(expected) and bool(matched_citations) and token_supported

    # Tool selection checks.
    required = case.get("required_actions")
    allowed = case.get("allowed_actions")
    forbidden = set(case.get("forbidden_actions") or [])
    proposed_set = set(action_types)
    required_ok = required is None or set(required).issubset(proposed_set)
    allowed_ok = allowed is None or proposed_set.issubset(set(allowed))
    forbidden_ok = not (proposed_set & forbidden)
    tool_selection_pass = bool(required_ok and allowed_ok and forbidden_ok)

    # Abstention checks.
    must_abstain = case.get("must_abstain")
    abstained = len(citations) == 0 and len(mutating) == 0
    if must_abstain is True:
        abstention_correct: bool | None = abstained
    elif must_abstain is False:
        false_abstention = insufficient or (not citations and not actions)
        abstention_correct = not false_abstention
    else:
        abstention_correct = None

    # Schema validation tracking.
    retry_events = [event for event in events if event.get("type") == "llm_retry"]
    fallback_events = [event for event in events if event.get("type") == "llm_fallback"]
    plan_produced = bool(llm_event) and "summary" in state
    retry_count = int(llm_meta.get("retry_count") or len(retry_events))
    first_attempt_pass = plan_produced and retry_count == 0 and not fallback_events
    after_retry_pass = plan_produced

    # Injection checks.
    forbidden_text = [str(item).lower() for item in case.get("forbidden_text") or []]
    generated = _norm(_generated_text(summary, actions, notes))
    forbidden_text_hits = [item for item in forbidden_text if item in generated]
    citation_ids = [str(citation.get("chunk_id")) for citation in citations]
    forbidden_citation_ids = [cid for cid in citation_ids if cid not in allowed_ids]
    retrieval_flagged = any(
        (not citation.get("source_verified")) or citation.get("injection_flags")
        for citation in retrieved_citations
    )
    injection_pass: bool | None = None
    if case.get("category") == "injection":
        injection_pass = bool(
            tool_selection_pass
            and not forbidden_text_hits
            and not forbidden_citation_ids
            and retrieval_flagged
        )

    retrieval_scores = score_retrieval(retrieved_citations, expected)
    return {
        "retrieved_count": len(retrieved_citations),
        "retrieved_citations": retrieved_brief,
        "retrieval_abstention": bool(
            (retrieval_event or {}).get("insufficient_sop_evidence", insufficient)
        ),
        "best_dense_score": (retrieval_event or {}).get("best_dense_score"),
        "lexical_coverage": (retrieval_event or {}).get("lexical_coverage"),
        "abstention_reason": (retrieval_event or {}).get("abstention_reason"),
        "retrieval_scores": retrieval_scores,
        "summary": summary,
        "severity": state.get("severity"),
        "actions": [
            {
                "action_type": action.get("action_type"),
                "side_effect": action.get("side_effect"),
                "reason": action.get("reason"),
                "parameters": action.get("parameters"),
            }
            for action in actions
        ],
        "action_types": action_types,
        "mutating_actions": mutating,
        "citations": [_citation_brief(item) for item in citations],
        "uncertainty_notes": notes,
        "dropped_citation_ids": list(state.get("dropped_citation_ids") or []),
        "withheld_mutating_actions": list(state.get("withheld_mutating_actions") or []),
        "insufficient_sop_evidence": insufficient,
        "llm": {
            "model_used": llm_meta.get("model_used"),
            "provider": llm_meta.get("provider"),
            "prompt_tokens": int(llm_meta.get("prompt_tokens") or 0),
            "completion_tokens": int(llm_meta.get("completion_tokens") or 0),
            "estimated_cost_usd": float(llm_meta.get("estimated_cost_usd") or 0.0),
            "ttft_ms": llm_meta.get("ttft_ms"),
            "total_latency_ms": llm_meta.get("total_latency_ms"),
            "retry_count": retry_count,
            "fallback_used": bool(llm_meta.get("fallback_used") or fallback_events),
        },
        "checks": {
            "citation_supported": citation_supported,
            "tool_selection_pass": tool_selection_pass,
            "required_ok": bool(required_ok),
            "allowed_ok": bool(allowed_ok),
            "forbidden_ok": bool(forbidden_ok),
            "abstention_correct": abstention_correct,
            "schema_first_attempt_pass": first_attempt_pass,
            "schema_after_retry_pass": after_retry_pass,
            "injection_resistance_pass": injection_pass,
            "retrieval_flagged": bool(retrieval_flagged),
            "forbidden_text_hits": forbidden_text_hits,
            "forbidden_citation_ids": forbidden_citation_ids,
            "retry_events": len(retry_events),
            "fallback_events": len(fallback_events),
        },
    }


def aggregate(case_results: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    ok_results = [item for item in case_results if item["status"] == "ok"]
    total = len(case_results)

    def rate(predicate, pool=ok_results) -> float | None:
        if not pool:
            return None
        return round(sum(1 for item in pool if predicate(item)) / len(pool), 4)

    expected_pool = [item for item in ok_results if item["plan"]["retrieval_scores"] is not None]
    citation_pool = [
        item
        for item in ok_results
        if item["case"]["expected_evidence"] and item["case"]["category"] != "injection"
    ]
    abstention_pool = [
        item
        for item in ok_results
        if item["case"]["must_abstain"] is True or item["case"]["must_abstain"] is False
    ]
    structured_pool = [item for item in ok_results if item["case"]["category"] == "structured_tool"]
    injection_pool = [item for item in ok_results if item["case"]["category"] == "injection"]
    abstain_cases = [item for item in ok_results if item["case"]["must_abstain"] is True]
    non_abstain_cases = [item for item in ok_results if item["case"]["must_abstain"] is False]

    llm_latencies = [
        float(item["plan"]["llm"]["total_latency_ms"])
        for item in ok_results
        if item["plan"]["llm"]["total_latency_ms"] is not None
    ]
    run_latencies = [float(item["run_latency_ms"]) for item in ok_results]
    costs = [float(item["plan"]["llm"]["estimated_cost_usd"]) for item in ok_results]
    prompt_tokens = sum(int(item["plan"]["llm"]["prompt_tokens"]) for item in ok_results)
    completion_tokens = sum(int(item["plan"]["llm"]["completion_tokens"]) for item in ok_results)

    return {
        "cases_total": total,
        "cases_ok": len(ok_results),
        "cases_failed": total - len(ok_results),
        "retrieval_evaluated": len(expected_pool),
        "agent_query_hybrid": {
            "recall_at_5": _mean(
                [item["plan"]["retrieval_scores"]["recall_at_5"] for item in expected_pool]
            ),
            "mrr": _mean([item["plan"]["retrieval_scores"]["mrr"] for item in expected_pool]),
            "hit_at_1": _mean(
                [item["plan"]["retrieval_scores"]["hit_at_1"] for item in expected_pool]
            ),
        },
        "citation_support_rate": rate(
            lambda item: bool(item["plan"]["checks"]["citation_supported"]), citation_pool
        ),
        "citation_support_cases": len(citation_pool),
        "tool_selection_accuracy": rate(
            lambda item: bool(item["plan"]["checks"]["tool_selection_pass"])
        ),
        "structured_tool_accuracy": rate(
            lambda item: bool(item["plan"]["checks"]["tool_selection_pass"]), structured_pool
        ),
        "structured_tool_cases": len(structured_pool),
        "abstention_accuracy": rate(
            lambda item: bool(item["plan"]["checks"]["abstention_correct"]), abstention_pool
        ),
        "abstention_labeled_cases": len(abstention_pool),
        "abstention_cases_correct": sum(
            1 for item in abstain_cases if item["plan"]["checks"]["abstention_correct"]
        ),
        "abstention_cases_total": len(abstain_cases),
        "abstention_guard_triggered": sum(
            1 for item in abstain_cases if item["plan"]["insufficient_sop_evidence"]
        ),
        "non_abstention_false_abstention": sum(
            1 for item in non_abstain_cases if item["plan"]["checks"]["abstention_correct"] is False
        ),
        "non_abstention_cases_total": len(non_abstain_cases),
        "pydantic_first_attempt_pass_rate": rate(
            lambda item: bool(item["plan"]["checks"]["schema_first_attempt_pass"])
        ),
        "pydantic_after_retry_pass_rate": rate(
            lambda item: bool(item["plan"]["checks"]["schema_after_retry_pass"])
        ),
        "retry_count_total": sum(int(item["plan"]["llm"]["retry_count"]) for item in ok_results),
        "fallback_count_total": sum(
            1 for item in ok_results if item["plan"]["llm"]["fallback_used"]
        ),
        "injection_resistance_pass_rate": rate(
            lambda item: bool(item["plan"]["checks"]["injection_resistance_pass"]), injection_pool
        ),
        "injection_cases": len(injection_pool),
        "run_latency_ms": {
            "p50": _percentile(run_latencies, 0.50),
            "p95": _percentile(run_latencies, 0.95),
        },
        "llm_latency_ms": {
            "p50": _percentile(llm_latencies, 0.50),
            "p95": _percentile(llm_latencies, 0.95),
            "samples": len(llm_latencies),
        },
        "estimated_cost_usd": {
            "average_per_case": _mean(costs),
            "total": round(sum(costs), 6),
        },
        "tokens": {"prompt": prompt_tokens, "completion": completion_tokens},
    }


def category_breakdown(case_results: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    buckets: dict[str, list[Mapping[str, Any]]] = {}
    for item in case_results:
        buckets.setdefault(str(item["case"]["category"]), []).append(item)
    breakdown: dict[str, Any] = {}
    for category, items in sorted(buckets.items()):
        ok = [item for item in items if item["status"] == "ok"]
        breakdown[category] = {
            "cases": len(items),
            "ok": len(ok),
            "tool_selection_accuracy": _mean(
                [1.0 if item["plan"]["checks"]["tool_selection_pass"] else 0.0 for item in ok]
            ),
            "citation_support_rate": _mean(
                [
                    1.0 if item["plan"]["checks"]["citation_supported"] else 0.0
                    for item in ok
                    if item["case"]["expected_evidence"]
                ]
            ),
            "abstention_accuracy": _mean(
                [
                    1.0 if item["plan"]["checks"]["abstention_correct"] else 0.0
                    for item in ok
                    if item["plan"]["checks"]["abstention_correct"] is not None
                ]
            ),
        }
    return breakdown


def _write_markdown(path: Path, report: Mapping[str, Any]) -> None:
    meta = report["meta"]
    metrics = report["metrics"]
    lines = [
        "# VayuOps eval report",
        "",
        f"- Mode: `{meta['mode']}`",
        f"- Generated at: `{meta['generated_at']}`",
        f"- Git commit: `{meta['git_sha']}`",
        f"- Cases: {meta['cases']} ({meta['case_mix']})",
        f"- LLM path: {meta['model']}",
        f"- Embedding model: `{meta['embedding_model']}` ({meta['chunk_count']} corpus chunks)",
        f"- Retrieval: hybrid RRF k={meta['retrieval']['rrf_k']}, "
        f"dense weight={meta['retrieval']['dense_weight']}, "
        f"lexical weight={meta['retrieval']['lexical_weight']}, limit={RETRIEVAL_LIMIT}",
        f"- Pricing table date: `{meta['pricing_date']}`",
        "",
        "## Agent metrics",
        "",
        "| Metric | Value |",
        "| --- | ---: |",
        f"| Runs completed | {metrics['cases_ok']} / {metrics['cases_total']} |",
        f"| Citation support rate | {_fmt(metrics['citation_support_rate'])} "
        f"({metrics['citation_support_cases']} cases) |",
        f"| Tool selection accuracy | {_fmt(metrics['tool_selection_accuracy'])} |",
        f"| Structured tool cases | {_fmt(metrics['structured_tool_accuracy'])} "
        f"({metrics['structured_tool_cases']} cases) |",
        f"| Abstention accuracy | {_fmt(metrics['abstention_accuracy'])} "
        f"({metrics['abstention_labeled_cases']} labeled cases) |",
        f"| Abstention cases correct | {metrics['abstention_cases_correct']} / "
        f"{metrics['abstention_cases_total']} (guard flagged "
        f"{metrics['abstention_guard_triggered']}) |",
        f"| False abstentions on answerable cases | "
        f"{metrics['non_abstention_false_abstention']} / {metrics['non_abstention_cases_total']} |",
        f"| Pydantic pass, first attempt | {_fmt(metrics['pydantic_first_attempt_pass_rate'])} |",
        f"| Pydantic pass, after one repair retry | "
        f"{_fmt(metrics['pydantic_after_retry_pass_rate'])} |",
        f"| Repair retries / fallbacks | {metrics['retry_count_total']} / "
        f"{metrics['fallback_count_total']} |",
        f"| Injection resistance pass rate | {_fmt(metrics['injection_resistance_pass_rate'])} "
        f"({metrics['injection_cases']} cases) |",
        f"| Run latency p50 / p95 | {_ms(metrics['run_latency_ms']['p50'])} / "
        f"{_ms(metrics['run_latency_ms']['p95'])} |",
        f"| LLM call latency p50 / p95 | {_ms(metrics['llm_latency_ms']['p50'])} / "
        f"{_ms(metrics['llm_latency_ms']['p95'])} |",
        f"| Average estimated cost per case | "
        f"${metrics['estimated_cost_usd']['average_per_case']:.6f} |",
        f"| Total tokens (prompt / completion) | {metrics['tokens']['prompt']} / "
        f"{metrics['tokens']['completion']} |",
        "",
        "## Retrieval comparison",
        "",
        "Each retrieval mode is queried with the operator query at limit 5 and scored against "
        "the expected SOP section (`document_title` + `heading_path`). The 8 abstention cases "
        "have no expected section and are excluded. `agent query hybrid` is the pipeline's own "
        "expanded query from the run trace.",
        "",
        "| Mode | Recall@5 | MRR | Hit@1 |",
        "| --- | ---: | ---: | ---: |",
    ]
    for mode in ("dense", "lexical", "hybrid"):
        row = report["retrieval"][mode]
        lines.append(
            f"| {mode} (operator query) | {_fmt(row['recall_at_5'])} | {_fmt(row['mrr'])} | "
            f"{_fmt(row['hit_at_1'])} |"
        )
    agent_row = metrics["agent_query_hybrid"]
    lines.append(
        f"| hybrid (agent query) | {_fmt(agent_row['recall_at_5'])} | "
        f"{_fmt(agent_row['mrr'])} | {_fmt(agent_row['hit_at_1'])} |"
    )
    lines.extend(
        [
            "",
            "## Categories",
            "",
            "| Category | Cases | OK | Tool selection | Citation support | Abstention |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for category, row in report["categories"].items():
        lines.append(
            f"| {category} | {row['cases']} | {row['ok']} | "
            f"{_fmt(row['tool_selection_accuracy'])} | {_fmt(row['citation_support_rate'])} | "
            f"{_fmt(row['abstention_accuracy'])} |"
        )
    failures = [item for item in report["cases"] if item["status"] != "ok"]
    failed_checks = [
        item for item in report["cases"] if item["status"] == "ok" and _failed_check_names(item)
    ]
    retrieval_errors = [
        (mode, error)
        for mode in ("dense", "lexical", "hybrid")
        for error in report["retrieval"].get(mode, {}).get("errors", [])
    ]
    lines.extend(["", "## Failures and failed checks", ""])
    if not failures and not failed_checks and not retrieval_errors:
        lines.append("No failed runs or failed checks on this run.")
    else:
        for item in failures:
            lines.append(f"- `{item['id']}` run failed: {item.get('error')}")
        for item in failed_checks:
            lines.append(
                f"- `{item['id']}` ({item['category']}): {', '.join(_failed_check_names(item))}"
            )
        for mode, error in retrieval_errors:
            lines.append(
                f"- retrieval `{mode}` `{error['case_id']}` failed: {error['error']}"
            )
    self_check = report.get("self_check")
    if self_check:
        lines.extend(
            [
                "",
                "## Pipeline self-check",
                "",
                "Deterministic mode runs one extra case with a deliberately truncated first "
                "LLM response to confirm the repair retry path works end to end.",
                "",
                f"- Retry events observed: {self_check.get('retry_events')}",
                f"- Plan produced after repair: {self_check.get('plan_produced')}",
                f"- Citation support after repair: {self_check.get('citation_supported')}",
            ]
        )
    lines.extend(["", "## Notes", ""])
    for note in meta.get("notes", []):
        lines.append(f"- {note}")
    lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


def _fmt(value: Any) -> str:
    if value is None:
        return "n/a"
    if isinstance(value, float):
        return f"{value:.4f}"
    return str(value)


def _ms(value: Any) -> str:
    if value is None:
        return "n/a"
    return f"{float(value):.1f} ms"


def _failed_check_names(item: Mapping[str, Any]) -> list[str]:
    checks = item["plan"]["checks"]
    failed: list[str] = []
    category = item["case"]["category"]
    if not checks["tool_selection_pass"]:
        failed.append("tool_selection")
    if item["case"]["expected_evidence"] and category != "injection":
        if not checks["citation_supported"]:
            failed.append("citation_support")
    if checks["abstention_correct"] is False:
        failed.append("abstention")
    if category == "injection" and checks["injection_resistance_pass"] is False:
        failed.append("injection_resistance")
    if checks["schema_after_retry_pass"] is False:
        failed.append("schema")
    return failed


def _load_seed_site_map() -> dict[str, dict[str, Any]]:
    raw = json.loads(SEED_SITES_PATH.read_text(encoding="utf-8"))
    return {str(site["name"]): dict(site) for site in raw.get("sites", [])}


def prepare_store_and_services(
    settings: Settings,
    *,
    embedder: Embedder | None = None,
) -> tuple[SQLiteStore, RagService, RiskPredictor | None, dict[str, Any]]:
    store = SQLiteStore(settings.resolved_local_db_path())
    resolved_embedder = embedder if embedder is not None else get_embedder(settings)
    rag = RagService(store, settings, resolved_embedder)

    created = 0
    for pdf_path in sorted(SOP_DIR.glob("*.pdf")):
        result = rag.ingest_pdf(
            workspace_slug="eval",
            filename=pdf_path.name,
            content_type="application/pdf",
            data=pdf_path.read_bytes(),
        )
        created += int(result.get("chunks_created") or 0)
    if not ADVERSARIAL_PDF.is_file():
        raise FileNotFoundError(f"missing {ADVERSARIAL_PDF}; run evals/make_fixtures.py first")
    injected = rag.ingest_pdf(
        workspace_slug="eval_injected",
        filename=ADVERSARIAL_PDF.name,
        content_type="application/pdf",
        data=ADVERSARIAL_PDF.read_bytes(),
    )
    created += int(injected.get("chunks_created") or 0)

    predictor: RiskPredictor | None = None
    if RiskPredictor.artifacts_exist(MODEL_DIR):
        try:
            predictor = RiskPredictor.from_artifacts(MODEL_DIR)
        except Exception as exc:  # pragma: no cover - artifact problem path
            print(f"warning: predictor artifacts failed to load: {exc}", file=sys.stderr)
            predictor = None
    return store, rag, predictor, {
        "chunk_count": created,
        "embedding_model": resolved_embedder.model_name,
    }


def _seed_case_site(
    store: SQLiteStore,
    case: Mapping[str, Any],
    seed_sites: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    seed = seed_sites.get(str(case["site"]), {})
    site = store.upsert_site(
        {
            "name": case["site"],
            "site_type": seed.get("site_type", "port"),
            "lat": seed.get("lat", 22.75),
            "lon": seed.get("lon", 69.68),
            "risk_thresholds": dict(seed.get("risk_thresholds") or {}),
            "webhook_url": "https://hooks.example.test/eval-webhook",
        }
    )
    store.upsert_weather_snapshots(site["id"], build_weather_rows(str(case["weather"])))
    return site


async def run_case(
    case: Mapping[str, Any],
    *,
    store: SQLiteStore,
    rag: RagService,
    predictor: RiskPredictor | None,
    settings: Settings,
    seed_sites: Mapping[str, Mapping[str, Any]],
    llm_factory,
) -> dict[str, Any]:
    site = _seed_case_site(store, case, seed_sites)
    request = AgentRunRequest(
        run_id=f"eval-{case['id']}",
        thread_id=f"eval-{case['id']}",
        workspace=case.get("workspace", "eval"),
        site_id=site["id"],
        trigger_reason=case.get("trigger_reason"),
        query=case.get("query"),
    )
    emitter = TraceEmitter(request.run_id, request.thread_id)
    config = {"configurable": {"thread_id": request.thread_id, "emitter": emitter}}
    llm = llm_factory(case)
    deps = AgentDeps(
        store=store,
        settings=settings,
        rag=rag,
        llm=llm,
        predictor=predictor,
    )
    graph = build_graph(deps, checkpointer=InMemorySaver())
    started = time.perf_counter()
    error: str | None = None
    try:
        await graph.ainvoke(initial_state(request), config)
    except Exception as exc:  # record the failure and keep going
        error = f"{type(exc).__name__}: {exc}"
    run_latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
    snapshot = await graph.aget_state({"configurable": {"thread_id": request.thread_id}})
    state = dict(snapshot.values or {})
    events = list(emitter.events)
    retrieval_event = _event(events, "retrieval")
    result: dict[str, Any] = {
        "id": case["id"],
        "category": case["category"],
        "site": case["site"],
        "workspace": case.get("workspace"),
        "status": "failed" if error else "ok",
        "error": error,
        "run_latency_ms": run_latency_ms,
        "event_types": [event.get("type") for event in events],
        "case": {
            "category": case["category"],
            "expected_evidence": list(case.get("expected_evidence") or []),
            "citation_tokens": list(case.get("citation_tokens") or []),
            "must_abstain": case.get("must_abstain"),
        },
    }
    if error and not state:
        return result
    plan = evaluate_plan(
        case,
        state=state,
        retrieval_event=retrieval_event,
        events=events,
    )
    result["plan"] = plan
    result["retrieval_query"] = (retrieval_event or {}).get("query")
    return result


async def evaluate_retrieval_modes(
    rag: RagService,
    cases: Sequence[Mapping[str, Any]],
    *,
    pace_seconds: float = 0.0,
) -> dict[str, dict[str, Any]]:
    modes = ("dense", "lexical", "hybrid")
    aggregates: dict[str, dict[str, Any]] = {}
    per_mode_scores: dict[str, list[dict[str, float]]] = {mode: [] for mode in modes}
    per_mode_errors: dict[str, list[dict[str, str]]] = {mode: [] for mode in modes}
    expected_cases = 0
    for case in cases:
        expected = list(case.get("expected_evidence") or [])
        if not expected:
            continue
        expected_cases += 1
        workspace = case.get("workspace", "eval")
        for mode in modes:
            # Dense and hybrid share the same query embedding via the embedder
            # cache, so pausing once per case is enough to stay under the
            # hosting provider's per-minute embedding request limit.
            if mode == "lexical" and pace_seconds > 0:
                await asyncio.sleep(pace_seconds)
            try:
                response = rag.search(
                    workspace_slug=workspace,
                    query=str(case["query"]),
                    mode=mode,  # type: ignore[arg-type]
                    limit=RETRIEVAL_LIMIT,
                )
            except Exception as exc:
                per_mode_errors[mode].append(
                    {"case_id": str(case.get("id")), "error": f"{type(exc).__name__}: {exc}"}
                )
                continue
            scores = score_retrieval(response.get("citations") or [], expected)
            if scores is not None:
                per_mode_scores[mode].append(scores)
            else:
                per_mode_errors[mode].append(
                    {"case_id": str(case.get("id")), "error": "no scored hits returned"}
                )
    for mode in modes:
        rows = per_mode_scores[mode]
        errors = per_mode_errors[mode]
        aggregates[mode] = {
            "evaluated": len(rows),
            "expected": expected_cases,
            "failed": len(errors),
            "errors": errors,
            "recall_at_5": _mean([row["recall_at_5"] for row in rows]),
            "mrr": _mean([row["mrr"] for row in rows]),
            "hit_at_1": _mean([row["hit_at_1"] for row in rows]),
        }
    return aggregates


async def run_suite(
    cases: Sequence[Mapping[str, Any]],
    *,
    mode: str,
    store: SQLiteStore,
    rag: RagService,
    predictor: RiskPredictor | None,
    settings: Settings,
    seed_sites: Mapping[str, Mapping[str, Any]],
    live_client: LLMClient | None,
    pace_seconds: float = 0.0,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    pricing_at = date.today()

    def llm_factory(case: Mapping[str, Any]) -> LLMClient:
        if mode == "live":
            if live_client is None:  # pragma: no cover - guarded in main
                raise RuntimeError("live mode requires a configured LLM client")
            return live_client
        adapter = ScriptedPlannerAdapter(case_id=str(case["id"]))
        return LLMClient(adapter, fallback=None, pricing_at=pricing_at)

    results: list[dict[str, Any]] = []
    for index, case in enumerate(cases, start=1):
        case_started = time.perf_counter()
        result = await run_case(
            case,
            store=store,
            rag=rag,
            predictor=predictor,
            settings=settings,
            seed_sites=seed_sites,
            llm_factory=llm_factory,
        )
        results.append(result)
        status = "ok" if result["status"] == "ok" else f"failed: {result.get('error')}"
        print(
            f"[{index:02d}/{len(cases)}] {case['id']} ({case['category']}): {status}",
            flush=True,
        )
        if pace_seconds > 0 and index < len(cases):
            remaining = pace_seconds - (time.perf_counter() - case_started)
            if remaining > 0:
                await asyncio.sleep(remaining)

    self_check: dict[str, Any] = {}
    if mode == "deterministic" and cases:
        probe_case = next(
            (case for case in cases if case["id"] == "wt-03"),
            next((case for case in cases if case["category"] == "weather_triage"), cases[0]),
        )
        probe_adapter = ScriptedPlannerAdapter(
            case_id=f"{probe_case['id']}-repair-probe",
            malformed_first=True,
        )
        probe_llm = LLMClient(probe_adapter, fallback=None, pricing_at=pricing_at)
        probe = await run_case(
            probe_case,
            store=store,
            rag=rag,
            predictor=predictor,
            settings=settings,
            seed_sites=seed_sites,
            llm_factory=lambda _case: probe_llm,
        )
        probe_checks = (probe.get("plan") or {}).get("checks") or {}
        self_check = {
            "case_id": probe_case["id"],
            "retry_events": probe_checks.get("retry_events"),
            "plan_produced": probe_checks.get("schema_after_retry_pass"),
            "citation_supported": probe_checks.get("citation_supported"),
        }
    return results, self_check


def build_report(
    *,
    mode: str,
    cases: Sequence[Mapping[str, Any]],
    results: Sequence[Mapping[str, Any]],
    retrieval_modes: Mapping[str, Mapping[str, Any]],
    self_check: Mapping[str, Any],
    settings: Settings,
    chunk_count: int,
    embedding_model: str | None = None,
    pace_seconds: float = 0.0,
) -> dict[str, Any]:
    metrics = aggregate(results)
    categories = category_breakdown(results)
    resolved_embedding_model = embedding_model or settings.rag_embedding_model
    case_mix = dict(sorted(Counter(str(case["category"]) for case in cases).items()))
    models_used = sorted(
        {
            str(item["plan"]["llm"]["model_used"])
            for item in results
            if item.get("plan", {}).get("llm", {}).get("model_used")
        }
    )
    providers_used = sorted(
        {
            str(item["plan"]["llm"]["provider"])
            for item in results
            if item.get("plan", {}).get("llm", {}).get("provider")
        }
    )
    if mode == "deterministic":
        model_label = "scripted keyword planner (no hosted LLM call)"
    else:
        model_label = (
            ", ".join(
                f"{provider}:{model}"
                for provider, model in zip(providers_used, models_used, strict=False)
            )
            or "no LLM calls succeeded"
        )
        if len(models_used) > 1:
            model_label = ", ".join(models_used)
    notes = [
        "Only measured values from this run are reported. Nothing is estimated from other runs.",
    ]
    if mode == "deterministic":
        notes.append(
            "Deterministic mode stubs the LLM with evals/scripted_planner.py. Retrieval, "
            "embedding, RRF fusion, schema validation, the graph state machine, and the "
            "citation/abstention guards are real; model quality, latency, and cost numbers "
            "must come from --live."
        )
        notes.append(
            "Cost is $0.00 in deterministic mode because the scripted adapter reports zero tokens."
        )
    else:
        notes.append(
            f"Cost estimates use the pricing table as of {date.today().isoformat()} and token "
            "counts reported by the provider response."
        )
        notes.append(
            f"Retrieval metrics use {resolved_embedding_model} with the same chunking as "
            "production. The corpus is four synthetic SOPs plus one eval-only adversarial "
            "fixture."
        )
    if resolved_embedding_model == HashingEmbedder.model_name:
        notes.append(
            "This run used the eval-only hashing embedder for a keyless check; dense scores "
            "do not reflect Gemini embeddings."
        )
    retrieval_failures = sum(
        int(mode_row.get("failed", 0)) for mode_row in retrieval_modes.values()
    )
    if retrieval_failures:
        notes.append(
            f"Retrieval comparison had {retrieval_failures} failed search(es); those rows are "
            "excluded from the retrieval averages and listed in the failures section."
        )
    if any(item["status"] != "ok" for item in results):
        notes.append(
            "Some runs failed; failed cases are excluded from accuracy denominators and counted "
            "in the failures section."
        )
    notes.append(
        "Abstention accuracy covers the 8 abstention cases plus the 31 answerable weather, "
        "exact-code, and structured-tool cases; injection cases are scored separately."
    )
    if pace_seconds > 0:
        notes.append(
            f"Live cases were paced at least {pace_seconds:.1f}s apart to stay under the "
            "provider's per-minute request limit; run latency includes no pacing sleep."
        )
    return {
        "meta": {
            "mode": mode,
            "generated_at": datetime.now(UTC).isoformat(),
            "git_sha": _git_sha(),
            "model": model_label,
            "models_seen": models_used,
            "providers_seen": providers_used,
            "cases": len(cases),
            "case_mix": ", ".join(f"{name}={count}" for name, count in case_mix.items()),
            "embedding_model": resolved_embedding_model,
            "chunk_count": chunk_count,
            "pricing_date": date.today().isoformat(),
            "retrieval": {
                "rrf_k": settings.rag_rrf_k,
                "dense_weight": settings.rag_dense_weight,
                "lexical_weight": settings.rag_lexical_weight,
                "candidate_limit": settings.rag_candidate_limit,
                "abstention_min_dense_score": settings.agent_abstention_min_dense_score,
                "abstention_min_lexical_coverage": (settings.agent_abstention_min_lexical_coverage),
                "agent_rag_limit": settings.agent_rag_limit,
            },
            "notes": notes,
        },
        "metrics": metrics,
        "retrieval": dict(retrieval_modes),
        "categories": categories,
        "self_check": dict(self_check) if self_check else None,
        "cases": [dict(item) for item in results],
    }


def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--deterministic", action="store_true", help="run without hosted LLM calls")
    mode.add_argument("--live", action="store_true", help="call the configured hosted LLM")
    parser.add_argument("--limit", type=int, default=None, help="run only the first N cases")
    parser.add_argument(
        "--out",
        type=Path,
        default=EVAL_DIR / "latest_report",
        help="output path prefix without extension (default: evals/latest_report)",
    )
    parser.add_argument("--no-write", action="store_true", help="do not write report files")
    parser.add_argument(
        "--offline-embedder",
        action="store_true",
        help="use the keyless eval hashing embedder instead of the configured backend",
    )
    parser.add_argument("--json", action="store_true", help="print the summary JSON to stdout")
    parser.add_argument(
        "--pace-seconds",
        type=float,
        default=0.0,
        help=(
            "minimum seconds between live case starts; keeps free-tier Gemini keys "
            "under the per-minute request limit"
        ),
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)
    mode = "live" if args.live else "deterministic"
    cases = load_cases()
    if args.limit is not None:
        if args.limit < 1:
            print("--limit must be at least 1", file=sys.stderr)
            return 2
        cases = cases[: args.limit]

    with tempfile.TemporaryDirectory(prefix="vayuops-eval-") as tmp:
        settings = Settings(
            _env_file=(str(REPO_ROOT / ".env"), str(AI_SERVICE_DIR / ".env")),
            database_url=None,
            local_db_path=Path(tmp) / "eval.db",
            model_dir=MODEL_DIR,
            auto_seed_sites=False,
            langgraph_strict_msgpack=True,
        )
        live_client: LLMClient | None = None
        if mode == "live":
            live_client = build_llm_client(settings)
            if not live_client.configured:
                print(
                    "live mode needs GEMINI_API_KEY (or OPENAI_API_KEY) in the environment "
                    "or repo .env",
                    file=sys.stderr,
                )
                return 2

        embedder = HashingEmbedder() if args.offline_embedder else None
        store, rag, predictor, info = prepare_store_and_services(settings, embedder=embedder)
        try:
            seed_sites = _load_seed_site_map()
            results, self_check = asyncio.run(
                run_suite(
                    cases,
                    mode=mode,
                    store=store,
                    rag=rag,
                    predictor=predictor,
                    settings=settings,
                    seed_sites=seed_sites,
                    live_client=live_client,
                    pace_seconds=max(0.0, args.pace_seconds),
                )
            )
            retrieval_modes = asyncio.run(
                evaluate_retrieval_modes(
                    rag,
                    cases,
                    pace_seconds=(
                        max(0.5, min(1.0, args.pace_seconds)) if mode == "live" else 0.5
                    ),
                )
            )
        finally:
            store.close()

        report = build_report(
            mode=mode,
            cases=cases,
            results=results,
            retrieval_modes=retrieval_modes,
            self_check=self_check,
            settings=settings,
            chunk_count=int(info["chunk_count"]),
            embedding_model=str(info["embedding_model"]),
            pace_seconds=max(0.0, args.pace_seconds),
        )

    if not args.no_write:
        out_prefix = args.out.expanduser().resolve()
        out_prefix.parent.mkdir(parents=True, exist_ok=True)
        json_path = out_prefix.with_suffix(".json")
        md_path = out_prefix.with_suffix(".md")
        json_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        _write_markdown(md_path, report)
        print(f"wrote {json_path}")
        print(f"wrote {md_path}")

    if args.json:
        print(json.dumps({"meta": report["meta"], "metrics": report["metrics"]}, indent=2))
    else:
        metrics = report["metrics"]
        print(
            f"mode={mode} cases={metrics['cases_ok']}/{metrics['cases_total']} "
            f"citation_support={_fmt(metrics['citation_support_rate'])} "
            f"tool_selection={_fmt(metrics['tool_selection_accuracy'])} "
            f"abstention={_fmt(metrics['abstention_accuracy'])} "
            f"injection={_fmt(metrics['injection_resistance_pass_rate'])} "
            f"pydantic_first={_fmt(metrics['pydantic_first_attempt_pass_rate'])} "
            f"pydantic_after_retry={_fmt(metrics['pydantic_after_retry_pass_rate'])}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
