import math
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import torch
from fastapi.testclient import TestClient

from app.config import Settings
from app.ingestion.open_meteo import ForecastBundle, WeatherObservation
from app.main import create_app
from app.ml import service as ml_service
from app.ml.features import FEATURE_NAMES
from app.ml.model import RiskMLP, fit_feature_scaler, save_checkpoint, save_scaler
from app.ml.service import utc_hour


def _write_artifacts(directory: Path, *, seed: int = 5) -> Path:
    rng = np.random.default_rng(seed)
    training = rng.normal(size=(64, len(FEATURE_NAMES)))
    scaler = fit_feature_scaler(training, FEATURE_NAMES)
    torch.manual_seed(seed)
    model = RiskMLP(len(FEATURE_NAMES), hidden_dims=(12, 6), dropout=0.0)
    save_checkpoint(
        directory / "model.pt",
        model=model,
        scaler=scaler,
        model_version="risk_mlp_test",
        metadata={"decision_thresholds": {"watch": 0.5, "severe": 0.7}},
    )
    save_scaler(directory / "scaler.json", scaler)
    return directory


def _settings(tmp_path: Path, *, artifacts: bool = True) -> Settings:
    model_dir = _write_artifacts(tmp_path / "artifacts") if artifacts else tmp_path / "missing"
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "predict.db",
        model_dir=model_dir,
        auto_seed_sites=True,
    )


def _window_rows(count: int, *, end: datetime, gust_last: float = 30.0) -> list[dict]:
    rows = []
    for index in range(count):
        observed_at = end - timedelta(hours=count - 1 - index)
        gust = gust_last if index == count - 1 else 28.0 + 0.2 * index
        rows.append(
            {
                "observed_at": observed_at.isoformat().replace("+00:00", "Z"),
                "temp_c": 27.0,
                "wind_kmh": 15.0,
                "wind_gust_kmh": gust,
                "precip_mm": 0.0,
                "pressure_hpa": 1010.0,
                "visibility_m": 24000.0,
                "weather_code": 2,
            }
        )
    return rows


def test_health_reports_model_loaded_and_missing_artifacts_return_503(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path, artifacts=True))) as client:
        assert client.get("/health").json()["model_loaded"] is True
        response = client.post("/ml/predict", json={"window": _window_rows(18, end=utc_hour())})
        assert response.status_code == 200

    with TestClient(create_app(_settings(tmp_path, artifacts=False))) as client:
        assert client.get("/health").json()["model_loaded"] is False
        response = client.post("/ml/predict", json={"window": _window_rows(18, end=utc_hour())})
        assert response.status_code == 503
        assert "artifacts" in response.json()["detail"]


def test_predict_with_explicit_window_and_site_persists_prediction(tmp_path: Path) -> None:
    end = datetime(2026, 12, 27, 13, 0, tzinfo=UTC)
    with TestClient(create_app(_settings(tmp_path))) as client:
        mundra = next(site for site in client.get("/sites").json() if site["name"] == "Mundra Port")
        rows = _window_rows(24, end=end, gust_last=70.0)
        response = client.post("/ml/predict", json={"site_id": mundra["id"], "window": rows})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["id"]
        assert body["site_id"] == mundra["id"]
        assert body["model_version"] == "risk_mlp_test"
        assert body["window_end"] == "2026-12-27T13:00:00Z"
        assert 0.0 <= body["pytorch_score"] <= 1.0
        # A 70 km/h gust sits one third of the way from watch (60) to severe (90).
        assert math.isclose(body["rule_baseline_score"], 0.25 + 0.25 * 10 / 30, rel_tol=1e-4)
        assert body["risk_class"] in (0, 1, 2)
        assert len(body["probabilities"]) == 3
        assert math.isclose(sum(body["probabilities"]), 1.0, rel_tol=1e-5)
        assert math.isclose(
            body["pytorch_score"], body["probabilities"][1] + body["probabilities"][2], rel_tol=1e-6
        )
        assert body["features"]["wind_gust_max_kmh"] == 70.0
        assert len(body["top_contributing_features"]) == 5
        assert body["created_at"]

        stored = client.get("/predictions", params={"site_id": mundra["id"]}).json()
        assert len(stored) == 1
        assert stored[0]["id"] == body["id"]
        assert stored[0]["window_end"] == "2026-12-27T13:00:00Z"
        assert stored[0]["risk_class"] == body["risk_class"]


def test_predict_with_window_only_is_not_persisted(tmp_path: Path) -> None:
    end = datetime(2026, 12, 27, 13, 0, tzinfo=UTC)
    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.post("/ml/predict", json={"window": _window_rows(18, end=end)})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["id"] is None
        assert body["site_id"] is None
        assert client.get("/predictions").json() == []


def test_predict_validation_errors(tmp_path: Path) -> None:
    end = datetime(2026, 12, 27, 13, 0, tzinfo=UTC)
    with TestClient(create_app(_settings(tmp_path))) as client:
        assert client.post("/ml/predict", json={}).status_code == 400
        assert (
            client.post(
                "/ml/predict", json={"site_id": "nope", "window": _window_rows(18, end=end)}
            )
        ).status_code == 404
        short = client.post("/ml/predict", json={"window": _window_rows(5, end=end)})
        assert short.status_code == 422
        assert "at least 12" in short.json()["detail"]
        empty = client.post("/ml/predict", json={"window": []})
        assert empty.status_code == 422


def test_predict_for_site_uses_stored_snapshots_without_network(
    tmp_path: Path, monkeypatch
) -> None:
    now_floor = utc_hour()
    checked: dict[str, int] = {"calls": 0}

    async def fail_fetch(*args, **kwargs):
        checked["calls"] += 1
        raise AssertionError("live fetch should not be needed")

    monkeypatch.setattr(ml_service, "fetch_live_forecast", fail_fetch)
    # Insert snapshots through the app's store, stamped relative to the real clock.
    app = create_app(_settings(tmp_path))
    with TestClient(app) as client:
        mundra = next(site for site in client.get("/sites").json() if site["name"] == "Mundra Port")
        rows = [
            {
                "observed_at": now_floor - timedelta(hours=19 - index),
                "temp_c": 27.0,
                "wind_kmh": 15.0,
                "wind_gust_kmh": 28.0 + 0.2 * index,
                "precip_mm": 0.0,
                "pressure_hpa": 1010.0,
                "visibility_m": 24000.0,
                "weather_code": 2,
                "raw": {},
            }
            for index in range(20)
        ]
        app.state.store.upsert_weather_snapshots(mundra["id"], rows)

        response = client.post("/ml/predict", json={"site_id": mundra["id"]})
        assert response.status_code == 200, response.text
        body = response.json()
        assert checked["calls"] == 0
        assert body["window_end"] == now_floor.isoformat().replace("+00:00", "Z")
        assert body["id"]

        stored = client.get("/predictions").json()
        assert len(stored) == 1


def test_predict_for_site_fetches_live_when_store_is_empty(tmp_path: Path, monkeypatch) -> None:
    now_floor = utc_hour()
    calls: dict[str, int] = {"calls": 0}

    async def fake_fetch(client, *, latitude, longitude, **kwargs):
        calls["calls"] += 1
        return ForecastBundle(
            latitude=latitude,
            longitude=longitude,
            source="open_meteo",
            hourly=[
                WeatherObservation(
                    observed_at=now_floor + timedelta(hours=offset),
                    temp_c=26.0,
                    wind_kmh=14.0,
                    wind_gust_kmh=30.0 + abs(offset) * 0.1,
                    precip_mm=0.0,
                    pressure_hpa=1011.0,
                    visibility_m=24000.0,
                    weather_code=1,
                    raw={},
                )
                for offset in range(-24, 13)
            ],
        )

    monkeypatch.setattr(ml_service, "fetch_live_forecast", fake_fetch)
    with TestClient(create_app(_settings(tmp_path))) as client:
        rotterdam = next(
            site for site in client.get("/sites").json() if site["name"] == "Rotterdam Europort"
        )
        response = client.post("/ml/predict", json={"site_id": rotterdam["id"]})
        assert response.status_code == 200, response.text
        body = response.json()
        assert calls["calls"] == 1
        assert body["window_end"] == now_floor.isoformat().replace("+00:00", "Z")
        snapshots = client.get(
            "/snapshots", params={"site_id": rotterdam["id"], "limit": 500}
        ).json()
        assert len(snapshots) == 37

        # Second call uses the newly stored snapshots.
        second = client.post("/ml/predict", json={"site_id": rotterdam["id"]})
        assert second.status_code == 200
        assert calls["calls"] == 1
        assert len(client.get("/predictions").json()) == 2
