import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.config import Settings
from app.ingestion.http import UpstreamError
from app.ingestion.open_meteo import ForecastBundle, WeatherObservation
from app.ml import service as ml_service
from app.ml.service import has_trailing_window, load_site_window, persist_prediction, utc_hour
from app.seed import seed_sites
from app.store import create_store

NOW = datetime(2026, 12, 27, 13, 42, tzinfo=UTC)
NOW_FLOOR = datetime(2026, 12, 27, 13, 0, tzinfo=UTC)


def _row(observed_at: datetime, gust: float = 25.0) -> dict:
    return {
        "observed_at": observed_at,
        "temp_c": 25.0,
        "wind_kmh": 12.0,
        "wind_gust_kmh": gust,
        "precip_mm": 0.0,
        "pressure_hpa": 1012.0,
        "visibility_m": 24000.0,
        "weather_code": 1,
    }


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "ml-service.db",
        model_dir=tmp_path / "artifacts",
        auto_seed_sites=True,
    )


def test_utc_hour_and_has_trailing_window() -> None:
    assert utc_hour(NOW) == NOW_FLOOR
    naive = datetime(2026, 12, 27, 13, 42)
    assert utc_hour(naive) == NOW_FLOOR

    rows = [_row(NOW_FLOOR - timedelta(hours=offset)) for offset in range(18)]
    assert has_trailing_window(rows, NOW_FLOOR)
    # A row from the future does not compensate for a missing hour.
    with_gap = [_row(NOW_FLOOR - timedelta(hours=offset)) for offset in range(18) if offset != 5]
    with_gap.append(_row(NOW_FLOOR + timedelta(hours=1)))
    assert not has_trailing_window(with_gap, NOW_FLOOR)
    # Rows strictly in the future never count.
    assert not has_trailing_window(
        [_row(NOW_FLOOR + timedelta(hours=offset)) for offset in range(1, 20)], NOW_FLOOR
    )


def test_load_site_window_prefers_stored_snapshots(tmp_path: Path, monkeypatch) -> None:
    settings = _settings(tmp_path)
    store = create_store(settings)
    try:
        seed_sites(store, settings.resolved_seed_sites_path())
        site = next(item for item in store.list_sites() if item["name"] == "Mundra Port")
        stored_rows = [
            {**_row(NOW_FLOOR - timedelta(hours=offset), gust=30.0 + offset), "raw": {}}
            for offset in range(24, -1, -1)
        ]
        store.upsert_weather_snapshots(site["id"], stored_rows)
        # A future forecast row should be excluded from scoring.
        store.upsert_weather_snapshots(
            site["id"], [{**_row(NOW_FLOOR + timedelta(hours=1)), "raw": {}}]
        )

        async def fail_fetch(*args, **kwargs):
            raise AssertionError("live fetch should not run when snapshots cover the window")

        monkeypatch.setattr(ml_service, "fetch_live_forecast", fail_fetch)
        rows, origin = asyncio.run(load_site_window(store, settings, site, now=NOW))
        assert origin == "stored"
        assert rows[-1]["observed_at"] == NOW_FLOOR
        assert len(rows) == 25
    finally:
        store.close()


def test_load_site_window_fetches_and_stores_when_snapshots_are_short(
    tmp_path: Path, monkeypatch
) -> None:
    settings = _settings(tmp_path)
    store = create_store(settings)
    try:
        seed_sites(store, settings.resolved_seed_sites_path())
        site = next(item for item in store.list_sites() if item["name"] == "Mundra Port")
        # Only a partial trailing window is stored.
        store.upsert_weather_snapshots(
            site["id"],
            [{**_row(NOW_FLOOR - timedelta(hours=2)), "raw": {}}],
        )

        async def fake_fetch(client, *, latitude, longitude, **kwargs):
            assert kwargs["past_days"] == 1
            assert kwargs["forecast_days"] == 1
            return ForecastBundle(
                latitude=latitude,
                longitude=longitude,
                source="open_meteo",
                hourly=[
                    WeatherObservation(**_row(NOW_FLOOR + timedelta(hours=offset)), raw={})
                    for offset in range(-23, 12)
                ],
            )

        monkeypatch.setattr(ml_service, "fetch_live_forecast", fake_fetch)
        rows, origin = asyncio.run(load_site_window(store, settings, site, now=NOW))
        assert origin == "open_meteo"
        assert rows[-1]["observed_at"] == NOW_FLOOR
        assert all(row["observed_at"] <= NOW_FLOOR for row in rows)
        # Full live bundle (including forecast hours) is now stored.
        stored = store.list_weather_snapshots(site["id"], limit=500)
        assert len(stored) == 35
        assert stored[-1]["observed_at"] == NOW_FLOOR + timedelta(hours=11)
    finally:
        store.close()


def test_load_site_window_rejects_incomplete_live_forecast(tmp_path: Path, monkeypatch) -> None:
    settings = _settings(tmp_path)
    store = create_store(settings)
    try:
        seed_sites(store, settings.resolved_seed_sites_path())
        site = next(item for item in store.list_sites() if item["name"] == "Mundra Port")

        async def short_fetch(client, *, latitude, longitude, **kwargs):
            return ForecastBundle(
                latitude=latitude,
                longitude=longitude,
                source="open_meteo",
                hourly=[
                    WeatherObservation(**_row(NOW_FLOOR - timedelta(hours=offset)), raw={})
                    for offset in range(5)
                ],
            )

        monkeypatch.setattr(ml_service, "fetch_live_forecast", short_fetch)
        with pytest.raises(UpstreamError, match="trailing 18 hours"):
            asyncio.run(load_site_window(store, settings, site, now=NOW))
        assert store.list_weather_snapshots(site["id"], limit=500) == []
    finally:
        store.close()


def test_persist_prediction_stores_contract_fields(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    store = create_store(settings)
    try:
        seed_sites(store, settings.resolved_seed_sites_path())
        site = next(item for item in store.list_sites() if item["name"] == "Mundra Port")
        result = {
            "pytorch_score": 0.73,
            "risk_class": 1,
            "confidence": 0.61,
            "rule_baseline_score": 0.25,
            "features": {"wind_gust_max_kmh": 70.0},
            "top_contributing_features": [
                {
                    "feature": "wind_gust_max_kmh",
                    "value": 70.0,
                    "contribution": 0.4,
                    "direction": "increases_risk",
                }
            ],
            "window_end": NOW_FLOOR,
            "model_version": "risk_mlp_test",
        }
        prediction_id = persist_prediction(store, site["id"], result)
        rows = store.list_risk_predictions(site_id=site["id"])
        assert len(rows) == 1
        assert rows[0]["id"] == prediction_id
        assert rows[0]["risk_class"] == 1
        assert rows[0]["window_end"] == NOW_FLOOR
        assert rows[0]["features"] == {"wind_gust_max_kmh": 70.0}
    finally:
        store.close()
