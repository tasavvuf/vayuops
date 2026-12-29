import json
from datetime import date
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.config import Settings
from app.llm.client import LLMClient, ProviderResponse
from app.main import create_app

PRICING_DAY = date(2026, 12, 29)
PRIMARY_MODEL = "gemini-3.8-flash"


class FakeAdapter:
    provider = "gemini"
    model = PRIMARY_MODEL

    def __init__(self, responses: list[str]) -> None:
        self.responses = list(responses)
        self.calls: list[dict[str, Any]] = []

    async def generate(self, *, system_prompt: str, user_prompt: str, schema: type):
        self.calls.append({"system_prompt": system_prompt, "user_prompt": user_prompt})
        text = self.responses.pop(0)
        return ProviderResponse(text=text, prompt_tokens=120, completion_tokens=60, ttft_ms=12)


class FakeRag:
    def __init__(self, *, dense_score: float = 0.81) -> None:
        self.dense_score = dense_score
        self.queries: list[dict[str, Any]] = []

    def search(
        self,
        *,
        workspace_slug: str,
        query: str,
        mode: str = "hybrid",
        limit: int = 5,
        use_reranker: bool = False,
    ):
        self.queries.append({"workspace_slug": workspace_slug, "query": query, "limit": limit})
        return {
            "citations": [
                {
                    "chunk_id": "chunk-1",
                    "document_id": "doc-1",
                    "document_title": "Typhoon SOP",
                    "page_num": 2,
                    "heading_path": "Alerts > Gusts",
                    "excerpt": "Flag route delays when gusts exceed the severe threshold.",
                    "dense_score": self.dense_score,
                    "lexical_score": 0.4,
                    "rrf_score": 0.03,
                    "source_verified": True,
                    "injection_flags": [],
                }
            ],
            "untrusted_context": '<untrusted_reference index="1">SOP text</untrusted_reference>',
            "dense_candidates": 1,
            "lexical_candidates": 1,
            "latency_ms": 1.0,
        }


def _plan(*, citations: list[str] | None = None) -> str:
    return json.dumps(
        {
            "summary": "Severe gusts forecast over the terminal window.",
            "severity": "high",
            "recommended_actions": [
                {
                    "action_type": "flag_route_delay",
                    "side_effect": "mutating",
                    "reason": "Severe gusts exceed the route threshold.",
                    "parameters": [{"key": "lane", "value": "berth-4"}],
                },
                {
                    "action_type": "recheck_forecast",
                    "side_effect": "read",
                    "reason": "Confirm peak gust timing.",
                    "parameters": [],
                },
            ],
            "citations": citations if citations is not None else ["chunk-1", "ghost-chunk"],
            "uncertainty_notes": ["Peak gust timing is uncertain by two hours."],
            "confidence": 0.78,
        }
    )


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "agent-api.db",
        checkpoint_db_path=tmp_path / "agent-checkpoints.sqlite",
        model_dir=tmp_path / "artifacts",
        auto_seed_sites=False,
        langgraph_strict_msgpack=True,
    )


def _parse_sse(body: str) -> list[tuple[str, dict[str, Any]]]:
    parsed: list[tuple[str, dict[str, Any]]] = []
    for block in body.split("\n\n"):
        block = block.strip()
        if not block or block.startswith(":"):
            continue
        event_name = "message"
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                event_name = line.split(":", 1)[1].strip()
            elif line.startswith("data:"):
                data_lines.append(line.split(":", 1)[1].strip())
        if data_lines:
            parsed.append((event_name, json.loads("\n".join(data_lines))))
    return parsed


def _seed_site(app: Any, name: str = "Mundra Port") -> dict[str, Any]:
    return app.state.store.upsert_site(
        {
            "name": name,
            "site_type": "port",
            "lat": 22.75,
            "lon": 69.68,
            "risk_thresholds": {"wind_gust_watch_kmh": 60, "wind_gust_severe_kmh": 90},
            "webhook_url": "https://hooks.example.test/never-from-python",
        }
    )


def _app(tmp_path: Path, *, responses: list[str] | None = None, rag: FakeRag | None = None):
    adapter = FakeAdapter(responses if responses is not None else [_plan()])
    llm = LLMClient(adapter, pricing_at=PRICING_DAY)
    fake_rag = rag or FakeRag()
    app = create_app(_settings(tmp_path), llm_client=llm, agent_rag=fake_rag)
    return app, adapter, fake_rag


def _run_payload(site_id: str, *, thread_id: str = "thread-1", run_id: str = "run-1") -> dict:
    return {
        "run_id": run_id,
        "thread_id": thread_id,
        "workspace": "default",
        "site_id": site_id,
        "trigger_reason": "gust alert",
        "query": "Check berth closures",
    }


def test_stream_pauses_with_interrupt_and_get_reports_snapshot(tmp_path: Path) -> None:
    app, adapter, rag = _app(tmp_path)
    with TestClient(app) as client:
        site = _seed_site(app)

        response = client.post("/agent/runs/stream", json=_run_payload(site["id"]))

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        frames = _parse_sse(response.text)
        trace_events = [payload for name, payload in frames if name == "trace"]
        done_frames = [payload for name, payload in frames if name == "done"]
        assert len(done_frames) == 1

        types = [event["type"] for event in trace_events]
        assert types[0] == "node_start"
        assert types[-1] == "interrupt"
        assert types.count("tool_call") == 3
        assert "retrieval" in types and "llm_call" in types and "citation_filter" in types
        assert [event["seq"] for event in trace_events] == list(range(1, len(trace_events) + 1))

        interrupt_event = trace_events[-1]
        payload = interrupt_event["payload"]
        assert payload["run_id"] == "run-1"
        assert payload["thread_id"] == "thread-1"
        assert payload["site_id"] == site["id"]
        assert [action["action_type"] for action in payload["proposed_actions"]] == [
            "flag_route_delay",
            "recheck_forecast",
        ]
        assert [citation["chunk_id"] for citation in payload["citations"]] == ["chunk-1"]
        assert "webhook_url" not in json.dumps(payload)
        assert "never-from-python" not in response.text

        done = done_frames[0]
        assert done["status"] == "awaiting_approval"
        assert done["kind"] == "interrupted"
        assert done["run_id"] == "run-1"
        assert done["thread_id"] == "thread-1"
        assert done["interrupt"]["run_id"] == "run-1"
        assert done["final_payload"] is None
        assert done["error"] is None

        citation_filter = next(e for e in trace_events if e["type"] == "citation_filter")
        assert citation_filter["dropped_citation_ids"] == ["ghost-chunk"]
        llm_event = next(e for e in trace_events if e["type"] == "llm_call")
        assert llm_event["model_used"] == PRIMARY_MODEL
        assert llm_event["prompt_tokens"] == 120
        assert llm_event["completion_tokens"] == 60
        assert llm_event["ttft_ms"] == 12

        snapshot = client.get("/agent/runs/thread-1")
        assert snapshot.status_code == 200
        body = snapshot.json()
        assert body["status"] == "awaiting_approval"
        assert body["run_id"] == "run-1"
        assert body["site_id"] == site["id"]
        assert body["pending_nodes"] == ["human_approval_gate"]
        assert body["interrupt"]["run_id"] == "run-1"
        assert body["final_payload"] is None
        assert body["trace_events"][0]["type"] == "node_start"

        # Unknown thread, duplicate thread id, and unknown site are rejected before streaming.
        assert client.get("/agent/runs/does-not-exist").status_code == 404
        duplicate = client.post("/agent/runs/stream", json=_run_payload(site["id"]))
        assert duplicate.status_code == 409
        unknown_site = client.post(
            "/agent/runs/stream",
            json=_run_payload("missing-site", thread_id="thread-x"),
        )
        assert unknown_site.status_code == 404

        # The agent never called anything external and the fake RAG saw the workspace.
        assert rag.queries[0]["workspace_slug"] == "default"
        assert adapter.calls and "allowed_citation_chunk_ids" in adapter.calls[0]["user_prompt"]


def test_resume_approve_streams_final_and_completed_thread_conflicts(tmp_path: Path) -> None:
    app, _adapter, _rag = _app(tmp_path)
    with TestClient(app) as client:
        site = _seed_site(app)
        client.post("/agent/runs/stream", json=_run_payload(site["id"]))

        response = client.post(
            "/agent/runs/thread-1/resume",
            json={"decision": "approve", "reason_tag": "good", "notes": "Proceed with the plan"},
        )

        assert response.status_code == 200
        frames = _parse_sse(response.text)
        trace_events = [payload for name, payload in frames if name == "trace"]
        done = [payload for name, payload in frames if name == "done"][0]
        types = [event["type"] for event in trace_events]
        assert types == [
            "node_start",
            "approval",
            "node_end",
            "node_start",
            "node_end",
            "final",
        ]
        approval = trace_events[1]
        assert approval["decision"] == "approve"
        assert approval["reason_tag"] == "good"
        assert approval["notes"] == "Proceed with the plan"
        final_event = trace_events[-1]
        assert final_event["disposition"] == "approved"
        assert final_event["approved_action_count"] == 2
        assert final_event["approved_mutating_action_count"] == 1

        assert done["status"] == "approved"
        assert done["kind"] == "completed"
        assert done["error"] is None
        final_payload = done["final_payload"]
        assert final_payload["disposition"] == "approved"
        assert [a["action_type"] for a in final_payload["approved_actions"]] == [
            "flag_route_delay",
            "recheck_forecast",
        ]
        assert final_payload["operator_decision"] == {
            "decision": "approve",
            "reason_tag": "good",
            "notes": "Proceed with the plan",
        }
        assert final_payload["model_used"] == PRIMARY_MODEL
        assert final_payload["prompt_tokens"] == 120
        assert final_payload["estimated_cost_usd"] > 0

        snapshot = client.get("/agent/runs/thread-1").json()
        assert snapshot["status"] == "approved"
        assert snapshot["pending_nodes"] == []
        assert snapshot["interrupt"] is None
        assert snapshot["final_payload"]["disposition"] == "approved"

        second = client.post(
            "/agent/runs/thread-1/resume",
            json={"decision": "approve", "reason_tag": "good"},
        )
        assert second.status_code == 409

        unknown = client.post(
            "/agent/runs/missing-thread/resume",
            json={"decision": "approve", "reason_tag": "good"},
        )
        assert unknown.status_code == 404


def test_get_stream_starts_a_run_with_query_parameters(tmp_path: Path) -> None:
    app, _adapter, _rag = _app(tmp_path, responses=[_plan(), _plan()])
    with TestClient(app) as client:
        site = _seed_site(app)
        response = client.get(
            "/agent/runs/stream",
            params={
                "run_id": "run-get",
                "thread_id": "thread-get",
                "site_id": site["id"],
                "workspace": "default",
                "trigger_reason": "gust alert",
            },
        )
        assert response.status_code == 200
        done = [payload for name, payload in _parse_sse(response.text) if name == "done"][0]
        assert done["status"] == "awaiting_approval"
        assert done["run_id"] == "run-get"
        assert done["interrupt"]["run_id"] == "run-get"

        bad_workspace = client.get(
            "/agent/runs/stream",
            params={
                "run_id": "run-bad",
                "thread_id": "thread-bad",
                "site_id": site["id"],
                "workspace": "Bad Slug!",
            },
        )
        assert bad_workspace.status_code == 422


def test_edit_resume_flow_returns_edited_final_payload(tmp_path: Path) -> None:
    app, _adapter, _rag = _app(tmp_path)
    with TestClient(app) as client:
        site = _seed_site(app)
        client.post("/agent/runs/stream", json=_run_payload(site["id"]))

        response = client.post(
            "/agent/runs/thread-1/resume",
            json={
                "decision": "edit",
                "reason_tag": "wrong_severity",
                "notes": "Escalate and open a ticket.",
                "edited_payload": {
                    "severity": "critical",
                    "summary": "Cyclone Alpha is within 50 km with severe gusts.",
                    "recommended_actions": [
                        {
                            "action_type": "create_incident_ticket",
                            "reason": "Cyclone is within the escalation radius.",
                            "parameters": {"priority": "p1"},
                        }
                    ],
                    "citations": ["chunk-1", "invented-chunk"],
                },
            },
        )

        assert response.status_code == 200
        frames = _parse_sse(response.text)
        trace_events = [payload for name, payload in frames if name == "trace"]
        done = [payload for name, payload in frames if name == "done"][0]
        assert done["status"] == "edited"
        final = done["final_payload"]
        assert final["severity"] == "critical"
        assert final["summary"] == "Cyclone Alpha is within 50 km with severe gusts."
        assert [a["action_type"] for a in final["approved_actions"]] == ["create_incident_ticket"]
        assert final["approved_actions"][0]["side_effect"] == "mutating"
        assert [c["chunk_id"] for c in final["citations"]] == ["chunk-1"]
        assert "invented-chunk" in final["dropped_citation_ids"]
        assert "ghost-chunk" in final["dropped_citation_ids"]
        edit_filter = next(
            e
            for e in trace_events
            if e["type"] == "citation_filter" and e["source"] == "operator_edit"
        )
        assert edit_filter["dropped_citation_ids"] == ["invented-chunk"]
        approval = next(e for e in trace_events if e["type"] == "approval")
        assert approval["decision"] == "edit"
        assert "severity" in approval["edited_fields"]


def test_reject_resume_flow_has_no_approved_actions(tmp_path: Path) -> None:
    app, _adapter, _rag = _app(tmp_path)
    with TestClient(app) as client:
        site = _seed_site(app)
        client.post("/agent/runs/stream", json=_run_payload(site["id"]))

        response = client.post(
            "/agent/runs/thread-1/resume",
            json={
                "decision": "reject",
                "reason_tag": "unsafe_action",
                "notes": "Wait for port authority confirmation.",
            },
        )

        assert response.status_code == 200
        done = [payload for name, payload in _parse_sse(response.text) if name == "done"][0]
        assert done["status"] == "rejected"
        final = done["final_payload"]
        assert final["approved_actions"] == []
        assert [a["action_type"] for a in final["proposed_actions"]] == [
            "flag_route_delay",
            "recheck_forecast",
        ]
        assert final["operator_decision"]["decision"] == "reject"
        assert final["operator_decision"]["reason_tag"] == "unsafe_action"
        final_event = next(
            payload
            for name, payload in _parse_sse(response.text)
            if name == "trace" and payload["type"] == "final"
        )
        assert final_event["approved_action_count"] == 0
        assert final_event["approved_mutating_action_count"] == 0


def test_resume_payload_validation_errors(tmp_path: Path) -> None:
    app, _adapter, _rag = _app(tmp_path)
    with TestClient(app) as client:
        site = _seed_site(app)
        client.post("/agent/runs/stream", json=_run_payload(site["id"]))

        missing_edit = client.post(
            "/agent/runs/thread-1/resume",
            json={"decision": "edit", "reason_tag": "good"},
        )
        assert missing_edit.status_code == 422
        extra_edit = client.post(
            "/agent/runs/thread-1/resume",
            json={
                "decision": "approve",
                "reason_tag": "good",
                "edited_payload": {"summary": "nope"},
            },
        )
        assert extra_edit.status_code == 422
        bad_reason = client.post(
            "/agent/runs/thread-1/resume",
            json={"decision": "approve", "reason_tag": "not-a-tag"},
        )
        assert bad_reason.status_code == 422
        # Validation failures do not consume the pending interrupt.
        ok = client.post(
            "/agent/runs/thread-1/resume",
            json={"decision": "approve", "reason_tag": "good"},
        )
        assert ok.status_code == 200
        assert [p for n, p in _parse_sse(ok.text) if n == "done"][0]["status"] == "approved"


def test_schema_failure_after_repair_emits_error_and_failed_done(tmp_path: Path) -> None:
    app, adapter, _rag = _app(tmp_path, responses=["not json", "still not json"])
    with TestClient(app) as client:
        site = _seed_site(app)
        response = client.post("/agent/runs/stream", json=_run_payload(site["id"]))

        assert response.status_code == 200
        frames = _parse_sse(response.text)
        trace_events = [payload for name, payload in frames if name == "trace"]
        done = [payload for name, payload in frames if name == "done"][0]
        types = [event["type"] for event in trace_events]
        assert "llm_retry" in types
        assert types[-1] == "error"
        error_event = trace_events[-1]
        assert error_event["stage"] == "run"
        assert "LLMSchemaError" in error_event["message"]
        assert "after one repair retry" in error_event["message"]
        assert len(adapter.calls) == 2
        assert done["status"] == "failed"
        assert done["kind"] == "failed"
        assert done["interrupt"] is None
        assert done["final_payload"] is None
        assert "LLMSchemaError" in done["error"]
        assert "interrupt" not in types
