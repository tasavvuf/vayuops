from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.store import SQLiteStore

BASE_TIME = datetime(2026, 12, 27, 0, 0, tzinfo=UTC)


def _site(name: str = "Test Port", site_type: str = "port") -> dict:
    return {
        "name": name,
        "site_type": site_type,
        "lat": 22.75,
        "lon": 69.68,
        "risk_thresholds": {"wind_gust_watch_kmh": 60},
        "webhook_url": None,
    }


def _snapshots(count: int = 3) -> list[dict]:
    return [
        {
            "observed_at": BASE_TIME + timedelta(hours=index),
            "temp_c": 25.0 + index,
            "wind_kmh": 12.0,
            "wind_gust_kmh": 30.0 + index,
            "precip_mm": 0.1 * index,
            "pressure_hpa": 1012.0,
            "visibility_m": 24000.0,
            "weather_code": 1,
            "raw": {"time": f"hour-{index}"},
        }
        for index in range(count)
    ]


@pytest.fixture
def store(tmp_path: Path):
    instance = SQLiteStore(tmp_path / "vayuops-test.db")
    yield instance
    instance.close()


def test_upsert_site_is_idempotent_by_name(store: SQLiteStore) -> None:
    first = store.upsert_site(_site())
    second = store.upsert_site({**_site(), "site_type": "container_terminal", "lat": 23.0})

    assert first["id"] == second["id"]
    assert second["site_type"] == "container_terminal"
    assert second["lat"] == 23.0
    assert store.count_sites() == 1

    store.upsert_site(_site("Another Port"))
    names = [site["name"] for site in store.list_sites()]
    assert names == ["Another Port", "Test Port"]


def test_site_round_trip_keeps_json_and_utc_timestamps(store: SQLiteStore) -> None:
    created = store.upsert_site(_site())
    fetched = store.get_site(created["id"])
    assert fetched is not None
    assert fetched["risk_thresholds"] == {"wind_gust_watch_kmh": 60}
    assert fetched["created_at"].tzinfo == UTC
    assert store.get_site("missing") is None


def test_upsert_weather_snapshots_is_idempotent(store: SQLiteStore) -> None:
    site = store.upsert_site(_site())
    rows = _snapshots(3)
    assert store.upsert_weather_snapshots(site["id"], rows) == 3
    assert store.upsert_weather_snapshots(site["id"], rows) == 3

    updated = [{**row, "wind_gust_kmh": 99.0} for row in rows[:1]]
    store.upsert_weather_snapshots(site["id"], updated)

    stored = store.list_weather_snapshots(site["id"], limit=10)
    assert len(stored) == 3
    assert all(item["observed_at"].tzinfo == UTC for item in stored)
    assert [item["wind_gust_kmh"] for item in stored] == [99.0, 31.0, 32.0]
    assert stored[0]["source"] == "open_meteo"


def test_weather_limit_returns_most_recent_rows_in_chronological_order(store: SQLiteStore) -> None:
    site = store.upsert_site(_site())
    store.upsert_weather_snapshots(site["id"], _snapshots(5))
    stored = store.list_weather_snapshots(site["id"], limit=2)
    assert [item["temp_c"] for item in stored] == [28.0, 29.0]


def test_weather_time_bounds_filter_rows(store: SQLiteStore) -> None:
    site = store.upsert_site(_site())
    store.upsert_weather_snapshots(site["id"], _snapshots(4))
    stored = store.list_weather_snapshots(
        site["id"],
        start=BASE_TIME + timedelta(hours=1),
        end=BASE_TIME + timedelta(hours=2),
    )
    assert [item["temp_c"] for item in stored] == [26.0, 27.0]


def test_hazard_upsert_replaces_impacts_and_keeps_one_row(store: SQLiteStore) -> None:
    first_site = store.upsert_site(_site("Site A"))
    second_site = store.upsert_site(_site("Site B"))
    hazard = {
        "external_id": "EONET_TEST_1",
        "source": "nasa_eonet",
        "category": "Floods",
        "title": "Flood fixture",
        "severity": None,
        "geometry": {"type": "Point", "coordinates": [69.7, 22.8]},
        "occurred_at": BASE_TIME,
        "closed_at": None,
        "source_url": "https://example.test/event",
        "raw_payload": {"id": "EONET_TEST_1"},
    }
    first_id = store.upsert_hazard(hazard, {first_site["id"]: 10.0, second_site["id"]: 500.0})
    second_id = store.upsert_hazard(
        {**hazard, "title": "Flood fixture updated"},
        {first_site["id"]: 8.0},
    )
    assert first_id == second_id

    hazards = store.list_hazards()
    assert len(hazards) == 1
    stored = hazards[0]
    assert stored["title"] == "Flood fixture updated"
    assert stored["geometry"]["coordinates"] == [69.7, 22.8]
    assert stored["nearest_site"] == {
        "site_id": first_site["id"],
        "site_name": "Site A",
        "distance_km": 8.0,
    }


def test_list_hazards_filters_by_distance_and_orders_newest_first(store: SQLiteStore) -> None:
    site = store.upsert_site(_site("Near Site"))
    base = {
        "source": "nasa_eonet",
        "category": "Severe Storms",
        "severity": None,
        "geometry": {"type": "Point", "coordinates": [0.0, 0.0]},
        "closed_at": None,
        "source_url": None,
        "raw_payload": {},
    }
    store.upsert_hazard(
        {**base, "external_id": "OLD_NEAR", "title": "Old near", "occurred_at": BASE_TIME},
        {site["id"]: 25.0},
    )
    store.upsert_hazard(
        {
            **base,
            "external_id": "NEW_FAR",
            "title": "New far",
            "occurred_at": BASE_TIME + timedelta(hours=5),
        },
        {site["id"]: 400.0},
    )
    everything = store.list_hazards(limit=10)
    assert [item["external_id"] for item in everything] == ["NEW_FAR", "OLD_NEAR"]

    nearby = store.list_hazards(limit=10, max_distance_km=100.0)
    assert [item["external_id"] for item in nearby] == ["OLD_NEAR"]


def test_risk_prediction_round_trip_and_filter(store: SQLiteStore) -> None:
    first_site = store.upsert_site(_site("Site A"))
    second_site = store.upsert_site(_site("Site B"))
    prediction = {
        "site_id": first_site["id"],
        "model_version": "risk_mlp_v1",
        "pytorch_score": 0.72,
        "rule_baseline_score": 0.5,
        "risk_class": 1,
        "confidence": 0.66,
        "features": {"wind_gust_max_kmh": 64.0},
        "top_contributing_features": [
            {"feature": "wind_gust_max_kmh", "value": 64.0, "contribution": 0.2,
             "direction": "increases_risk"}
        ],
        "window_end": BASE_TIME + timedelta(hours=12),
    }
    first_id = store.insert_risk_prediction(prediction)
    store.insert_risk_prediction({**prediction, "site_id": second_site["id"]})

    all_rows = store.list_risk_predictions(limit=10)
    assert len(all_rows) == 2
    assert first_id in {row["id"] for row in all_rows}
    assert all_rows[0]["created_at"].tzinfo == UTC

    filtered = store.list_risk_predictions(site_id=first_site["id"], limit=10)
    assert len(filtered) == 1
    row = filtered[0]
    assert row["pytorch_score"] == 0.72
    assert row["features"] == {"wind_gust_max_kmh": 64.0}
    assert row["top_contributing_features"][0]["feature"] == "wind_gust_max_kmh"
    assert row["window_end"] == BASE_TIME + timedelta(hours=12)
