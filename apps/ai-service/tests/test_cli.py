from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app import cli
from app.config import Settings


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "cli.db",
        model_dir=tmp_path / "artifacts",
        auto_seed_sites=False,
    )


def test_cli_seed_then_sites_and_snapshots(tmp_path: Path, capsys) -> None:
    settings = _settings(tmp_path)
    assert cli.main(["seed"], settings) == 0
    assert "upserted 6 seed sites" in capsys.readouterr().out

    assert cli.main(["sites"], settings) == 0
    out = capsys.readouterr().out
    assert "Mundra Port" in out
    assert "Rotterdam Europort" in out

    store = cli.create_store(settings)
    try:
        site = cli._resolve_site(store, "mundra port")
        store.upsert_weather_snapshots(
            site["id"],
            [
                {
                    "observed_at": datetime(2026, 12, 27, 0, 0, tzinfo=UTC) + timedelta(hours=1),
                    "temp_c": 26.5,
                    "wind_kmh": 18.0,
                    "wind_gust_kmh": 44.0,
                    "precip_mm": 0.0,
                    "pressure_hpa": 1011.0,
                    "visibility_m": 24000.0,
                    "weather_code": 2,
                    "raw": {},
                }
            ],
        )
    finally:
        store.close()

    assert cli.main(["snapshots", "--site", "Mundra Port"], settings) == 0
    out = capsys.readouterr().out
    assert "2026-12-27T01:00:00Z" in out
    assert "44.0" in out

    with pytest.raises(SystemExit):
        cli.main(["snapshots", "--site", "No Such Site"], settings)


def test_cli_ingest_weather_and_hazards_with_fakes(tmp_path: Path, monkeypatch, capsys) -> None:
    from app.ingestion import service as ingestion_service
    from app.ingestion.nasa_eonet import parse_eonet_payload
    from app.ingestion.open_meteo import ForecastBundle, WeatherObservation

    settings = _settings(tmp_path)

    async def fake_weather(client, *, latitude, longitude, **kwargs):
        now = datetime(2026, 12, 27, 12, 0, tzinfo=UTC)
        return ForecastBundle(
            latitude=latitude,
            longitude=longitude,
            source="open_meteo",
            hourly=[
                WeatherObservation(
                    observed_at=now + timedelta(hours=offset),
                    temp_c=25.0,
                    wind_kmh=10.0,
                    wind_gust_kmh=20.0,
                    precip_mm=0.0,
                    pressure_hpa=1012.0,
                    visibility_m=24000.0,
                    weather_code=1,
                    raw={},
                )
                for offset in range(-24, 25)
            ],
        )

    async def fake_eonet(client, **kwargs):
        import json

        fixture = Path(__file__).parent / "fixtures" / "eonet_v3_open.json"
        return parse_eonet_payload(json.loads(fixture.read_text()))

    monkeypatch.setattr(ingestion_service, "fetch_live_forecast", fake_weather)
    monkeypatch.setattr(
        ingestion_service, "_utc_now", lambda: datetime(2026, 12, 27, 12, 20, tzinfo=UTC)
    )
    monkeypatch.setattr(ingestion_service, "fetch_open_events", fake_eonet)

    assert cli.main(["seed"], settings) == 0
    capsys.readouterr()

    weather_args = ["ingest-weather", "--site", "Mundra Port", "--hours", "6", "--past-days", "0"]
    assert cli.main(weather_args, settings) == 0
    out = capsys.readouterr().out
    assert "1/1 sites ok" in out
    assert "7 snapshots upserted" in out

    assert cli.main(["ingest-hazards"], settings) == 0
    out = capsys.readouterr().out
    assert "parsed=2 upserted=2 skipped=2 site_impacts=12" in out

    assert cli.main(["hazards", "--limit", "5"], settings) == 0
    out = capsys.readouterr().out
    assert "EONET_27376" in out
    assert "EONET_27433" in out

    assert cli.main(["predictions"], settings) == 0
    assert "no risk predictions stored" in capsys.readouterr().out
