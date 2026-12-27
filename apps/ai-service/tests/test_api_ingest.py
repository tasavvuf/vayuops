import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.ingestion import service as ingestion_service
from app.ingestion.http import UpstreamError
from app.ingestion.nasa_eonet import parse_eonet_payload
from app.ingestion.open_meteo import ForecastBundle, WeatherObservation
from app.main import create_app

FIXTURES = Path(__file__).parent / "fixtures"
NOW = datetime(2026, 12, 27, 13, 30, tzinfo=UTC)
NOW_FLOOR = datetime(2026, 12, 27, 13, 0, tzinfo=UTC)


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "api.db",
        model_dir=tmp_path / "artifacts",
        auto_seed_sites=True,
    )


def _bundle(latitude: float, longitude: float) -> ForecastBundle:
    rows = []
    for offset in range(-24, 49):
        observed_at = NOW_FLOOR + timedelta(hours=offset)
        rows.append(
            WeatherObservation(
                observed_at=observed_at,
                temp_c=25.0 + (offset % 5) * 0.4,
                wind_kmh=15.0,
                wind_gust_kmh=32.0 + abs(offset) * 0.1,
                precip_mm=0.0,
                pressure_hpa=1012.0,
                visibility_m=24000.0,
                weather_code=1,
                raw={"offset": offset},
            )
        )
    return ForecastBundle(
        latitude=latitude,
        longitude=longitude,
        source="open_meteo",
        hourly=rows,
    )


def _eonet_result():
    payload = json.loads((FIXTURES / "eonet_v3_open.json").read_text())
    return parse_eonet_payload(payload)


def test_weather_ingest_stores_and_upserts_idempotently(tmp_path: Path, monkeypatch) -> None:
    async def fake_fetch(client, *, latitude, longitude, **kwargs):
        return _bundle(latitude, longitude)

    monkeypatch.setattr(ingestion_service, "fetch_live_forecast", fake_fetch)
    monkeypatch.setattr(ingestion_service, "_utc_now", lambda: NOW)

    with TestClient(create_app(_settings(tmp_path))) as client:
        sites = client.get("/sites").json()
        first = client.post("/ingest/weather", json={})
        assert first.status_code == 200, first.text
        body = first.json()
        assert body["sites_attempted"] == 6
        assert body["sites_succeeded"] == 6
        assert body["snapshots_upserted"] == 6 * 73
        mundra = next(site for site in sites if site["name"] == "Mundra Port")
        result = next(item for item in body["results"] if item["site_id"] == mundra["id"])
        assert result["fetched"] == 73
        assert result["upserted"] == 73
        assert result["error"] is None
        assert result["first_observed_at"] == "2026-12-26T13:00:00Z"
        assert result["last_observed_at"] == "2026-12-29T13:00:00Z"

        snapshots = client.get(
            "/snapshots", params={"site_id": mundra["id"], "limit": 500}
        ).json()
        assert len(snapshots) == 73
        observed = [row["observed_at"] for row in snapshots]
        assert observed == sorted(observed)
        assert snapshots[0]["observed_at"] == "2026-12-26T13:00:00Z"
        assert snapshots[0]["source"] == "open_meteo"

        second = client.post("/ingest/weather", json={})
        assert second.status_code == 200
        assert second.json()["snapshots_upserted"] == 6 * 73
        snapshots_after = client.get(
            "/snapshots", params={"site_id": mundra["id"], "limit": 500}
        ).json()
        assert len(snapshots_after) == 73


def test_weather_ingest_filters_site_ids_and_horizon(tmp_path: Path, monkeypatch) -> None:
    async def fake_fetch(client, *, latitude, longitude, **kwargs):
        return _bundle(latitude, longitude)

    monkeypatch.setattr(ingestion_service, "fetch_live_forecast", fake_fetch)
    monkeypatch.setattr(ingestion_service, "_utc_now", lambda: NOW)

    with TestClient(create_app(_settings(tmp_path))) as client:
        mundra = next(
            site for site in client.get("/sites").json() if site["name"] == "Mundra Port"
        )
        response = client.post(
            "/ingest/weather",
            json={"site_ids": [mundra["id"]], "hours": 24, "past_days": 0},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["sites_attempted"] == 1
        # Current hour through +24h inclusive, and nothing from yesterday.
        assert body["snapshots_upserted"] == 25
        assert body["results"][0]["first_observed_at"] == "2026-12-27T13:00:00Z"
        assert body["results"][0]["last_observed_at"] == "2026-12-28T13:00:00Z"

        missing = client.post("/ingest/weather", json={"site_ids": ["does-not-exist"]})
        assert missing.status_code == 404


def test_weather_ingest_total_upstream_failure_returns_502(tmp_path: Path, monkeypatch) -> None:
    async def fake_fail(client, *, latitude, longitude, **kwargs):
        raise UpstreamError("open_meteo", "request failed after 4 attempts: http 503")

    monkeypatch.setattr(ingestion_service, "fetch_live_forecast", fake_fail)
    monkeypatch.setattr(ingestion_service, "_utc_now", lambda: NOW)

    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.post("/ingest/weather", json={})
    assert response.status_code == 502
    detail = response.json()["detail"]
    assert detail["sites_attempted"] == 6
    assert detail["sites_succeeded"] == 0
    assert all(item["error"] for item in detail["results"])


def test_hazard_ingest_upserts_with_site_distances(tmp_path: Path, monkeypatch) -> None:
    async def fake_fetch_open(client, **kwargs):
        return _eonet_result()

    monkeypatch.setattr(ingestion_service, "fetch_open_events", fake_fetch_open)

    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.post("/ingest/hazards", json={})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["fetched"] == 4
        assert body["parsed"] == 2
        assert body["upserted"] == 2
        assert body["skipped"] == 2
        assert body["site_impacts"] == 12
        by_external = {item["external_id"]: item for item in body["hazards"]}
        flood = by_external["EONET_27433"]
        assert flood["geometry"]["type"] == "Polygon"
        assert flood["nearest_site"] is not None
        assert flood["nearest_site"]["distance_km"] > 1000

        hazards = client.get("/hazards", params={"limit": 10}).json()
        assert len(hazards) == 2
        assert hazards[0]["external_id"] == "EONET_27376"  # newest occurred_at first

        again = client.post("/ingest/hazards", json={})
        assert again.status_code == 200
        assert again.json()["upserted"] == 2
        assert len(client.get("/hazards", params={"limit": 10}).json()) == 2

        nearby = client.get("/hazards", params={"max_distance_km": 1000}).json()
        assert nearby == []


def test_hazard_ingest_upstream_error_returns_502(tmp_path: Path, monkeypatch) -> None:
    async def fake_fail(client, **kwargs):
        raise UpstreamError("nasa_eonet", "request failed after 4 attempts: http 500")

    monkeypatch.setattr(ingestion_service, "fetch_open_events", fake_fail)

    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.post("/ingest/hazards", json={})
    assert response.status_code == 502
    detail = response.json()["detail"]
    assert detail["error"] == "upstream_error"
    assert detail["source"] == "nasa_eonet"
    assert "http 500" in detail["message"]


def test_predictions_starts_empty(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.get("/predictions")
    assert response.status_code == 200
    assert response.json() == []


def test_weather_ingest_requests_enough_forecast_days(tmp_path: Path, monkeypatch) -> None:
    captured: list[dict] = []

    async def fake_fetch(client, *, latitude, longitude, **kwargs):
        captured.append(kwargs)
        return _bundle(latitude, longitude)

    monkeypatch.setattr(ingestion_service, "fetch_live_forecast", fake_fetch)
    monkeypatch.setattr(ingestion_service, "_utc_now", lambda: NOW)
    with TestClient(create_app(_settings(tmp_path))) as client:
        mundra = next(
            site for site in client.get("/sites").json() if site["name"] == "Mundra Port"
        )
        response = client.post(
            "/ingest/weather",
            json={"site_ids": [mundra["id"]], "hours": 24, "past_days": 0},
        )
    assert response.status_code == 200
    # At 13:30 UTC one forecast day only reaches 23:00 UTC, so 24h ahead needs two.
    assert captured[0]["forecast_days"] == 2
    assert captured[0]["past_days"] == 0
