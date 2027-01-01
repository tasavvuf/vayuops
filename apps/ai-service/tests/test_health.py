from pathlib import Path

from fastapi.testclient import TestClient

from app import __version__
from app.config import Settings
from app.main import create_app


def _settings(tmp_path: Path, *, auto_seed: bool = False) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "health.db",
        model_dir=tmp_path / "artifacts",
        auto_seed_sites=auto_seed,
    )


def test_health(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path))) as client:
        response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body == {
        "status": "ok",
        "service": "vayuops-ai-service",
        "version": __version__,
        "store": "sqlite",
        "model_loaded": False,
    }


def test_startup_auto_seeds_six_sites(tmp_path: Path) -> None:
    with TestClient(create_app(_settings(tmp_path, auto_seed=True))) as client:
        sites = client.get("/sites").json()
        health = client.get("/health").json()
    assert health["model_loaded"] is False
    assert len(sites) == 6
    assert {site["name"] for site in sites} >= {"Mundra Port", "Rotterdam Europort"}
