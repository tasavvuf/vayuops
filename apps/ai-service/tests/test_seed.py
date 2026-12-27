import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.config import REPO_ROOT, Settings
from app.ml.rubric import DEFAULT_RISK_THRESHOLDS
from app.seed import ensure_seed_sites, load_seed_sites, seed_sites
from app.store import SQLiteStore

SEED_PATH = REPO_ROOT / "sample_data" / "seed_sites.json"


def test_seed_file_has_six_real_sites() -> None:
    sites = load_seed_sites(SEED_PATH)
    assert len(sites) == 6
    names = {site["name"] for site in sites}
    assert names == {
        "Mundra Port",
        "Kandla Container Yard",
        "Nhava Sheva Terminal",
        "Rotterdam Europort",
        "Houston Energy Corridor",
        "Surat Solar Park",
    }
    for site in sites:
        assert -90 <= site["lat"] <= 90
        assert -180 <= site["lon"] <= 180
        thresholds = site["risk_thresholds"]
        assert thresholds["wind_gust_watch_kmh"] < thresholds["wind_gust_severe_kmh"]
        assert thresholds["visibility_watch_m"] > thresholds["visibility_severe_m"]
        assert thresholds == DEFAULT_RISK_THRESHOLDS
        assert site["site_type"]


def test_seed_upsert_is_idempotent(tmp_path: Path) -> None:
    store = SQLiteStore(tmp_path / "seed.db")
    try:
        assert seed_sites(store, SEED_PATH) == 6
        first_ids = {site["name"]: site["id"] for site in store.list_sites()}
        assert seed_sites(store, SEED_PATH) == 6
        second_ids = {site["name"]: site["id"] for site in store.list_sites()}
        assert first_ids == second_ids
        assert store.count_sites() == 6
    finally:
        store.close()


def test_ensure_seed_sites_only_runs_when_empty(tmp_path: Path) -> None:
    store = SQLiteStore(tmp_path / "seed.db")
    settings = Settings(_env_file=None, seed_sites_path=SEED_PATH)
    try:
        assert ensure_seed_sites(store, settings) == 6
        assert ensure_seed_sites(store, settings) == 0
        assert store.count_sites() == 6
    finally:
        store.close()


def test_seed_rejects_duplicate_names(tmp_path: Path) -> None:
    bad = {
        "sites": [
            {"name": "A", "site_type": "port", "lat": 1.0, "lon": 2.0},
            {"name": "A", "site_type": "port", "lat": 3.0, "lon": 4.0},
        ]
    }
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(bad))
    with pytest.raises(ValidationError, match="duplicate"):
        load_seed_sites(path)


def test_seed_rejects_out_of_range_coordinates(tmp_path: Path) -> None:
    bad = {"sites": [{"name": "A", "site_type": "port", "lat": 91.0, "lon": 2.0}]}
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(bad))
    with pytest.raises(ValidationError):
        load_seed_sites(path)
