from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "sites.db",
        model_dir=tmp_path / "artifacts",
        auto_seed_sites=False,
    )


def _payload(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "name": "Porbandar Jetty",
        "site_type": "port",
        "lat": 21.64,
        "lon": 69.6,
        "risk_thresholds": {"wind_gust_watch_kmh": 55, "wind_gust_severe_kmh": 85},
        "webhook_url": "http://localhost:8080/api/mock-erp-webhook",
    }
    body.update(overrides)
    return body


def test_create_site_returns_site_and_persists(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.post("/sites", json=_payload())
        assert response.status_code == 201
        site = response.json()
        assert site["id"]
        assert site["name"] == "Porbandar Jetty"
        assert site["lat"] == 21.64
        assert site["risk_thresholds"] == {"wind_gust_watch_kmh": 55, "wind_gust_severe_kmh": 85}
        listed = client.get("/sites").json()
    assert [row["id"] for row in listed] == [site["id"]]


def test_create_site_trims_fields_and_rejects_duplicate_name(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path))) as client:
        first = client.post("/sites", json=_payload(name="  Porbandar Jetty  "))
        assert first.status_code == 201
        assert first.json()["name"] == "Porbandar Jetty"
        duplicate = client.post("/sites", json=_payload(name="porbandar jetty"))
        assert duplicate.status_code == 409
        assert duplicate.json()["detail"] == "site 'porbandar jetty' already exists"
        assert len(client.get("/sites").json()) == 1


def test_create_site_validates_coordinates_thresholds_and_url(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path))) as client:
        assert client.post("/sites", json=_payload(lat=95)).status_code == 422
        assert client.post("/sites", json=_payload(lon=-181)).status_code == 422
        assert client.post("/sites", json=_payload(name="   ")).status_code == 422
        assert (
            client.post("/sites", json=_payload(risk_thresholds={"wind_watch_kmh": -1})).status_code
            == 422
        )
        assert (
            client.post("/sites", json=_payload(webhook_url="ftp://example.test/hook")).status_code
            == 422
        )
        no_webhook = client.post("/sites", json=_payload(name="Valid", webhook_url=None))
        assert no_webhook.status_code == 201
        assert client.get("/sites").json()[0]["webhook_url"] is None
