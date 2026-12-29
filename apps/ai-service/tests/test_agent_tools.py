from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.agent.tools import (
    SiteTools,
    ToolInputError,
    site_requires_approval,
    summarize_hazards,
    summarize_site_metadata,
    summarize_weather,
)
from app.store import SQLiteStore

BASE_TIME = datetime(2026, 12, 29, 0, 0, tzinfo=UTC)


def _site(name: str, *, lat: float = 22.75, **thresholds) -> dict:
    return {
        "name": name,
        "site_type": "port",
        "lat": lat,
        "lon": 69.68,
        "risk_thresholds": {"wind_gust_watch_kmh": 60, **thresholds},
        "webhook_url": "https://hooks.example.test/secret-site-hook",
    }


def _hazard(external_id: str, *, closed: bool = False) -> dict:
    return {
        "source": "nasa_eonet",
        "external_id": external_id,
        "category": "Severe Storms",
        "title": f"Storm {external_id}",
        "severity": 2,
        "geometry": {"type": "Point", "coordinates": [69.7, 22.8]},
        "occurred_at": BASE_TIME,
        "closed_at": BASE_TIME + timedelta(hours=6) if closed else None,
        "source_url": f"https://example.test/{external_id}",
        "raw_payload": {},
    }


@pytest.fixture
def store(tmp_path: Path):
    instance = SQLiteStore(tmp_path / "tools.db")
    yield instance
    instance.close()


def _seed(store: SQLiteStore):
    port = store.upsert_site(_site("Mundra Port"))
    yard = store.upsert_site(_site("Kandla Yard", lat=23.0))
    store.upsert_weather_snapshots(
        port["id"],
        [
            {
                "observed_at": BASE_TIME + timedelta(hours=index),
                "temp_c": 24.0 + index,
                "wind_kmh": 30.0 + index,
                "wind_gust_kmh": 50.0 + index * 5,
                "precip_mm": 2.5,
                "pressure_hpa": 1008.0 - index,
                "visibility_m": 4000.0,
                "weather_code": 61,
            }
            for index in range(8)
        ],
    )
    store.upsert_hazard(
        _hazard("NEAR_1"),
        {port["id"]: 42.5, yard["id"]: 300.0},
    )
    store.upsert_hazard(
        _hazard("FAR_1"),
        {port["id"]: 900.0, yard["id"]: 20.0},
    )
    store.upsert_hazard(
        _hazard("CLOSED_1", closed=True),
        {port["id"]: 10.0, yard["id"]: 400.0},
    )
    return port, yard


def test_site_metadata_omits_webhook_url_and_reports_approval_policy(store: SQLiteStore) -> None:
    port, yard = _seed(store)
    tools = SiteTools(store)

    all_sites = tools.list_site_metadata()
    assert all_sites["site_count"] == 2
    assert {site["name"] for site in all_sites["sites"]} == {"Mundra Port", "Kandla Yard"}
    for site in all_sites["sites"]:
        assert "webhook_url" not in site
        assert "webhook_secret" not in site
        assert site["requires_approval"] is True

    one = tools.list_site_metadata(yard["id"])
    assert one["site_count"] == 1
    assert one["sites"][0]["id"] == yard["id"]
    assert summarize_site_metadata(one) == "Kandla Yard (port) at 23.000, 69.680"
    with pytest.raises(ToolInputError, match="unknown site"):
        tools.list_site_metadata("missing")

    assert site_requires_approval(port) is True
    assert site_requires_approval({"risk_thresholds": {"require_approval": False}}) is False
    assert site_requires_approval({"risk_thresholds": {"require_approval": "false"}}) is True
    assert site_requires_approval({}) is True


def test_weather_tool_summarizes_stored_rows_and_limits_preview(store: SQLiteStore) -> None:
    port, yard = _seed(store)
    tools = SiteTools(store)

    weather = tools.get_weather_forecast(port["id"], limit=8)
    assert weather["snapshot_count"] == 8
    assert weather["first_observed_at"] == BASE_TIME.isoformat()
    assert weather["latest_observed_at"] == (BASE_TIME + timedelta(hours=7)).isoformat()
    assert weather["latest"]["wind_gust_kmh"] == 85.0
    assert weather["window"] == {
        "max_wind_kmh": 37.0,
        "max_gust_kmh": 85.0,
        "total_precip_mm": 20.0,
        "min_pressure_hpa": 1001.0,
        "min_visibility_m": 4000.0,
    }
    assert len(weather["hourly"]) == 6
    assert weather["hourly"][0]["observed_at"] == (BASE_TIME + timedelta(hours=2)).isoformat()
    assert "8 snapshots" in summarize_weather(weather)
    assert "85.0 km/h" in summarize_weather(weather)

    empty = tools.get_weather_forecast(yard["id"])
    assert empty["snapshot_count"] == 0
    assert empty["hourly"] == []
    assert summarize_weather(empty) == "no stored weather snapshots"
    with pytest.raises(ToolInputError, match="unknown site"):
        tools.get_weather_forecast("missing")


def test_nearby_hazards_filters_by_site_distance_and_active_state(store: SQLiteStore) -> None:
    port, yard = _seed(store)
    tools = SiteTools(store)

    nearby = tools.get_nearby_hazards(port["id"], max_distance_km=100.0)
    assert nearby["hazard_count"] == 1
    assert nearby["hazards"][0]["external_id"] == "NEAR_1"
    assert nearby["hazards"][0]["distance_km"] == 42.5
    assert nearby["hazards"][0]["closed_at"] is None
    assert "1 hazard within 100.0 km" in summarize_hazards(nearby)

    with_closed = tools.get_nearby_hazards(port["id"], max_distance_km=100.0, include_closed=True)
    # Same occurred_at, so the closer hazard sorts first.
    assert [item["external_id"] for item in with_closed["hazards"]] == ["CLOSED_1", "NEAR_1"]
    assert with_closed["hazards"][0]["closed_at"] == (BASE_TIME + timedelta(hours=6)).isoformat()

    # The far hazard is close to the yard, not the port.
    yard_nearby = tools.get_nearby_hazards(yard["id"], max_distance_km=50.0)
    assert [item["external_id"] for item in yard_nearby["hazards"]] == ["FAR_1"]

    none = tools.get_nearby_hazards(yard["id"], max_distance_km=10.0)
    assert none["hazard_count"] == 0
    assert summarize_hazards(none) == "no active hazards within 10.0 km"

    with pytest.raises(ToolInputError, match="negative"):
        tools.get_nearby_hazards(port["id"], max_distance_km=-1)
    with pytest.raises(ToolInputError, match="limit"):
        tools.get_nearby_hazards(port["id"], limit=0)


def test_tools_do_not_modify_store(store: SQLiteStore) -> None:
    port, _yard = _seed(store)
    tools = SiteTools(store)
    before_sites = store.list_sites()
    before_weather = store.list_weather_snapshots(port["id"], limit=50)
    before_hazards = store.list_site_hazards(port["id"], include_closed=True, limit=50)

    tools.list_site_metadata()
    tools.get_weather_forecast(port["id"])
    tools.get_nearby_hazards(port["id"], include_closed=True)

    assert store.list_sites() == before_sites
    assert store.list_weather_snapshots(port["id"], limit=50) == before_weather
    assert store.list_site_hazards(port["id"], include_closed=True, limit=50) == before_hazards
