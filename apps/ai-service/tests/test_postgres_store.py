"""Optional Postgres checks. Run when TEST_DATABASE_URL points at a migrated database."""

import os
import uuid
from datetime import UTC, datetime, timedelta

import psycopg
import pytest

from app.store import PostgresStore

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(
    not TEST_DATABASE_URL,
    reason="set TEST_DATABASE_URL to a Postgres database with infra/sql/001_init.sql applied",
)


@pytest.fixture
def pg_store():
    assert TEST_DATABASE_URL is not None
    store = PostgresStore(TEST_DATABASE_URL)
    store.ensure_schema()
    prefix = f"pgtest-{uuid.uuid4().hex[:8]}"
    yield store, prefix
    names = [
        f"{prefix}-Mundra Port",
        f"{prefix}-Kandla Yard",
    ]
    hazard_ids = [f"{prefix}-hazard-1", f"{prefix}-hazard-2"]
    with psycopg.connect(TEST_DATABASE_URL, autocommit=True) as conn:
        conn.execute("DELETE FROM hazard_events WHERE external_id = ANY(%s)", (hazard_ids,))
        conn.execute("DELETE FROM monitored_sites WHERE name = ANY(%s)", (names,))
    store.close()


def test_postgres_store_round_trip(pg_store) -> None:
    store, prefix = pg_store
    base_time = datetime(2026, 12, 27, 0, 0, tzinfo=UTC)

    first = store.upsert_site(
        {
            "name": f"{prefix}-Mundra Port",
            "site_type": "port",
            "lat": 22.75,
            "lon": 69.68,
            "risk_thresholds": {"wind_gust_watch_kmh": 60},
            "webhook_url": None,
        }
    )
    second = store.upsert_site(
        {
            "name": f"{prefix}-Kandla Yard",
            "site_type": "container_yard",
            "lat": 23.0,
            "lon": 70.21,
            "risk_thresholds": {},
            "webhook_url": None,
        }
    )
    assert first["id"] != second["id"]

    rows = [
        {
            "observed_at": base_time + timedelta(hours=index),
            "temp_c": 25.0 + index,
            "wind_kmh": 12.0,
            "wind_gust_kmh": 30.0 + index,
            "precip_mm": 0.0,
            "pressure_hpa": 1012.0,
            "visibility_m": 24000.0,
            "weather_code": 1,
            "raw": {"hour": index},
        }
        for index in range(3)
    ]
    assert store.upsert_weather_snapshots(first["id"], rows) == 3
    assert store.upsert_weather_snapshots(first["id"], rows) == 3
    stored = store.list_weather_snapshots(first["id"], limit=2)
    assert [item["temp_c"] for item in stored] == [26.0, 27.0]
    assert stored[-1]["observed_at"].tzinfo is not None

    hazard = {
        "external_id": f"{prefix}-hazard-1",
        "source": "nasa_eonet",
        "category": "Floods",
        "title": "Fixture flood",
        "severity": None,
        "geometry": {
            "type": "Polygon",
            "coordinates": [[[69.6, 22.7], [69.6, 22.8], [69.75, 22.8], [69.6, 22.7]]],
        },
        "occurred_at": base_time,
        "closed_at": None,
        "source_url": None,
        "raw_payload": {"id": f"{prefix}-hazard-1"},
    }
    hazard_id = store.upsert_hazard(hazard, {first["id"]: 0.0, second["id"]: 48.2})
    updated_id = store.upsert_hazard({**hazard, "title": "Updated flood"}, {first["id"]: 0.0})
    assert updated_id == hazard_id
    hazards = store.list_hazards(limit=50)
    stored_hazard = next(item for item in hazards if item["external_id"] == hazard["external_id"])
    assert stored_hazard["title"] == "Updated flood"
    assert stored_hazard["geometry"]["type"] == "Polygon"
    assert stored_hazard["nearest_site"]["site_id"] == first["id"]
    assert stored_hazard["nearest_site"]["distance_km"] == 0.0

    prediction_id = store.insert_risk_prediction(
        {
            "site_id": first["id"],
            "model_version": "risk_mlp_v1",
            "pytorch_score": 0.4,
            "rule_baseline_score": 0.3,
            "risk_class": 1,
            "confidence": 0.5,
            "features": {"wind_gust_max_kmh": 55.0},
            "top_contributing_features": [],
            "window_end": base_time + timedelta(hours=12),
        }
    )
    predictions = store.list_risk_predictions(site_id=first["id"], limit=5)
    assert predictions[0]["id"] == prediction_id
    assert predictions[0]["features"] == {"wind_gust_max_kmh": 55.0}
