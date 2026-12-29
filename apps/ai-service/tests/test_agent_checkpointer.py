import json
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.types import Command

from app.agent.checkpointer import (
    build_serializer,
    normalize_psycopg_dsn,
    open_checkpointer,
)
from app.agent.graph import AgentDeps, build_graph, initial_state
from app.agent.schemas import AgentRunRequest
from app.config import Settings
from app.llm.client import LLMClient, ProviderResponse
from app.store import SQLiteStore

PLAN = json.dumps(
    {
        "summary": "Severe gusts forecast.",
        "severity": "high",
        "recommended_actions": [
            {
                "action_type": "flag_route_delay",
                "side_effect": "mutating",
                "reason": "Severe gust threshold crossed.",
                "parameters": [{"key": "lane", "value": "berth-4"}],
            }
        ],
        "citations": ["chunk-1"],
        "uncertainty_notes": [],
        "confidence": 0.8,
    }
)


class FakeAdapter:
    provider = "gemini"
    model = "gemini-3.8-flash"

    async def generate(self, *, system_prompt: str, user_prompt: str, schema: type):
        return ProviderResponse(text=PLAN, prompt_tokens=100, completion_tokens=50, ttft_ms=5)


class FakeRag:
    def search(self, **kwargs):
        return {
            "citations": [
                {
                    "chunk_id": "chunk-1",
                    "document_id": "doc-1",
                    "document_title": "Typhoon SOP",
                    "page_num": 2,
                    "heading_path": "Alerts",
                    "excerpt": "Flag route delays above the severe gust threshold.",
                    "dense_score": 0.9,
                    "lexical_score": 0.4,
                    "rrf_score": 0.03,
                    "source_verified": True,
                    "injection_flags": [],
                }
            ],
            "untrusted_context": '<untrusted_reference index="1">SOP</untrusted_reference>',
            "dense_candidates": 1,
            "lexical_candidates": 1,
        }


class CustomThing:
    pass


def test_normalize_psycopg_dsn() -> None:
    assert normalize_psycopg_dsn("postgres://u:p@host:5432/db") == ("postgresql://u:p@host:5432/db")
    assert normalize_psycopg_dsn("postgresql://u:p@host:5432/db") == (
        "postgresql://u:p@host:5432/db"
    )
    assert normalize_psycopg_dsn("  postgres://u@h/db  ") == "postgresql://u@h/db"


def test_strict_serializer_round_trips_plain_state_and_rejects_custom_objects(
    tmp_path: Path,
) -> None:
    settings = Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "cp.db",
        auto_seed_sites=False,
        langgraph_strict_msgpack=True,
    )
    serializer = build_serializer(settings)
    plain = {"summary": "ok", "scores": [0.1, 0.2], "meta": {"count": 2, "ok": True}}
    payload = serializer.dumps_typed(plain)
    assert serializer.loads_typed(payload) == plain
    with pytest.raises(TypeError):
        serializer.dumps_typed(CustomThing())


async def test_sqlite_checkpointer_persists_interrupt_across_restart(tmp_path: Path) -> None:
    settings = Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "agent.db",
        checkpoint_db_path=tmp_path / "checkpoints" / "agent.sqlite",
        auto_seed_sites=False,
        langgraph_strict_msgpack=True,
    )
    store = SQLiteStore(settings.local_db_path)
    site = store.upsert_site(
        {
            "name": "Mundra Port",
            "site_type": "port",
            "lat": 22.75,
            "lon": 69.68,
            "risk_thresholds": {"wind_gust_severe_kmh": 90},
            "webhook_url": None,
        }
    )
    now = datetime(2026, 12, 29, 12, 0, tzinfo=UTC)
    store.upsert_weather_snapshots(
        site["id"],
        [
            {
                "observed_at": now - timedelta(hours=17 - index),
                "temp_c": 25.0,
                "wind_kmh": 40.0,
                "wind_gust_kmh": 95.0,
                "precip_mm": 2.0,
                "pressure_hpa": 1001.0,
                "visibility_m": 2500.0,
            }
            for index in range(18)
        ],
    )

    def deps() -> AgentDeps:
        return AgentDeps(
            store=store,
            settings=settings,
            rag=FakeRag(),
            llm=LLMClient(FakeAdapter()),
            predictor=None,
        )

    request = AgentRunRequest(
        run_id="run-persist",
        thread_id="thread-persist",
        workspace="default",
        site_id=site["id"],
    )
    config = {"configurable": {"thread_id": "thread-persist"}}

    try:
        async with open_checkpointer(settings) as saver:
            graph = build_graph(deps(), checkpointer=saver)
            result = await graph.ainvoke(initial_state(request), config)
            assert "__interrupt__" in result
            assert result["__interrupt__"][0].value["run_id"] == "run-persist"

        # Fresh saver and graph on the same SQLite file: the interrupt must survive.
        async with open_checkpointer(settings) as reopened:
            graph = build_graph(deps(), checkpointer=reopened)
            snapshot = await graph.aget_state(config)
            assert snapshot.next == ("human_approval_gate",)
            assert snapshot.interrupts and snapshot.interrupts[0].value["run_id"] == "run-persist"

            resumed = await graph.ainvoke(
                Command(resume={"decision": "approve", "reason_tag": "good"}),
                config,
            )
            assert resumed["disposition"] == "approved"
            assert resumed["final_payload"]["approved_actions"][0]["action_type"] == (
                "flag_route_delay"
            )
            after = await graph.aget_state(config)
            assert after.next == ()
            assert after.interrupts == ()
    finally:
        store.close()


@pytest.mark.skipif(
    not os.getenv("VAYUOPS_TEST_DATABASE_URL"),
    reason="set VAYUOPS_TEST_DATABASE_URL to run the Postgres checkpointer test",
)
async def test_postgres_checkpointer_setup_and_round_trip() -> None:
    settings = Settings(
        _env_file=None,
        database_url=os.environ["VAYUOPS_TEST_DATABASE_URL"],
        auto_seed_sites=False,
        langgraph_strict_msgpack=True,
    )
    thread_id = f"pg-thread-{uuid4()}"
    async with open_checkpointer(settings) as saver:
        assert isinstance(saver, AsyncPostgresSaver)
        config = {"configurable": {"thread_id": thread_id}}
        checkpoint = {
            "v": 1,
            "id": str(uuid4()),
            "ts": datetime.now(UTC).isoformat(),
            "channel_values": {"run_id": "pg-run", "notes": ["a", "b"]},
            "channel_versions": {},
            "versions_seen": {},
            "pending_sends": [],
        }
        saved = await saver.aput(
            config,
            checkpoint,
            {"source": "input", "step": 1, "parents": {}},
            {},
        )
        loaded = await saver.aget_tuple({"configurable": {"thread_id": thread_id}})
        assert loaded is not None
        assert loaded.checkpoint["channel_values"]["run_id"] == "pg-run"
        assert saved["configurable"]["thread_id"] == thread_id
