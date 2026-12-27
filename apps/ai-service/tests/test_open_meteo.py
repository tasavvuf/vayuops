import asyncio
import copy
import json
from datetime import UTC, date, datetime
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError

from app.config import Settings
from app.ingestion.http import UpstreamError
from app.ingestion.open_meteo import (
    fetch_historical_forecast,
    fetch_live_forecast,
    parse_open_meteo_payload,
)

FIXTURES = Path(__file__).parent / "fixtures"


def _fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


async def _no_sleep(_: float) -> None:
    return None


def test_parse_live_fixture_normalizes_to_utc() -> None:
    bundle = parse_open_meteo_payload(_fixture("open_meteo_live.json"))
    assert bundle.source == "open_meteo"
    assert bundle.utc_offset_seconds == 0
    assert len(bundle.hourly) == 6
    first = bundle.hourly[0]
    assert first.observed_at == datetime(2026, 12, 27, 12, 0, tzinfo=UTC)
    assert first.observed_at.tzinfo == UTC
    assert first.temp_c == 24.1
    assert first.wind_kmh == 14.2
    assert first.wind_gust_kmh == 31.6
    assert first.precip_mm == 0.0
    assert first.pressure_hpa == 1014.2
    assert first.visibility_m == 24140.0
    assert first.weather_code == 1
    assert first.raw["wind_gusts_10m"] == 31.6


def test_parse_sorts_hourly_rows_chronologically() -> None:
    payload = _fixture("open_meteo_live.json")
    reversed_payload = copy.deepcopy(payload)
    for key, values in reversed_payload["hourly"].items():
        reversed_payload["hourly"][key] = list(reversed(values))
    bundle = parse_open_meteo_payload(reversed_payload)
    times = [row.observed_at for row in bundle.hourly]
    assert times == sorted(times)


def test_parse_historical_fixture() -> None:
    bundle = parse_open_meteo_payload(
        _fixture("open_meteo_historical.json"), source="open_meteo_historical"
    )
    assert bundle.source == "open_meteo_historical"
    assert bundle.hourly[2].wind_gust_kmh == 53.5
    assert bundle.hourly[3].precip_mm == 3.8
    assert bundle.hourly[0].observed_at.date() == date(2022, 6, 15)


def test_parse_rejects_mismatched_array_lengths() -> None:
    payload = _fixture("open_meteo_live.json")
    payload["hourly"]["wind_gusts_10m"] = payload["hourly"]["wind_gusts_10m"][:-1]
    with pytest.raises(ValidationError, match="wind_gusts_10m"):
        parse_open_meteo_payload(payload)


def test_parse_rejects_missing_variable_and_nonzero_offset() -> None:
    missing = _fixture("open_meteo_live.json")
    del missing["hourly"]["visibility"]
    with pytest.raises(ValidationError):
        parse_open_meteo_payload(missing)

    shifted = _fixture("open_meteo_live.json")
    shifted["utc_offset_seconds"] = 3600
    with pytest.raises(ValidationError, match="timezone=UTC"):
        parse_open_meteo_payload(shifted)


def test_parse_rejects_empty_series() -> None:
    payload = _fixture("open_meteo_live.json")
    for key in payload["hourly"]:
        payload["hourly"][key] = []
    with pytest.raises(ValidationError, match="no hourly rows"):
        parse_open_meteo_payload(payload)


def test_fetch_live_forecast_sends_expected_params() -> None:
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(dict(request.url.params))
        return httpx.Response(200, json=_fixture("open_meteo_live.json"))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await fetch_live_forecast(
                client,
                latitude=22.752955,
                longitude=69.684719,
                forecast_days=2,
                past_days=1,
                settings=Settings(_env_file=None),
                timeout=5,
                max_retries=0,
                sleep=_no_sleep,
            )

    bundle = asyncio.run(run())
    assert len(bundle.hourly) == 6
    assert seen["timezone"] == "UTC"
    assert seen["wind_speed_unit"] == "kmh"
    assert seen["forecast_days"] == "2"
    assert seen["past_days"] == "1"
    assert seen["hourly"] == (
        "temperature_2m,precipitation,weather_code,surface_pressure,"
        "visibility,wind_speed_10m,wind_gusts_10m"
    )


def test_fetch_live_forecast_wraps_schema_errors() -> None:
    bad = _fixture("open_meteo_live.json")
    bad["hourly"]["temperature_2m"] = bad["hourly"]["temperature_2m"][:2]

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=bad)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await fetch_live_forecast(
                client,
                latitude=22.75,
                longitude=69.68,
                settings=Settings(_env_file=None),
                max_retries=0,
                sleep=_no_sleep,
            )

    with pytest.raises(UpstreamError) as exc_info:
        asyncio.run(run())
    assert "temperature_2m" in exc_info.value.message


def test_fetch_historical_forecast_validates_date_window() -> None:
    settings = Settings(_env_file=None)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_fixture("open_meteo_historical.json"))

    async def run(start: date, end: date):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await fetch_historical_forecast(
                client,
                latitude=22.75,
                longitude=69.68,
                start_date=start,
                end_date=end,
                settings=settings,
                max_retries=0,
                sleep=_no_sleep,
            )

    with pytest.raises(ValueError, match="2022-01-01"):
        asyncio.run(run(date(2021, 12, 31), date(2022, 1, 2)))
    with pytest.raises(ValueError, match="end_date"):
        asyncio.run(run(date(2022, 6, 2), date(2022, 6, 1)))

    bundle = asyncio.run(run(date(2022, 6, 15), date(2022, 6, 16)))
    assert bundle.source == "open_meteo_historical"
    assert len(bundle.hourly) == 6


def test_fetch_historical_sends_start_and_end_dates() -> None:
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(dict(request.url.params))
        return httpx.Response(200, json=_fixture("open_meteo_historical.json"))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await fetch_historical_forecast(
                client,
                latitude=22.75,
                longitude=69.68,
                start_date=date(2022, 6, 15),
                end_date=date(2022, 6, 20),
                settings=Settings(_env_file=None),
                max_retries=0,
                sleep=_no_sleep,
            )

    bundle = asyncio.run(run())
    assert bundle.hourly
    assert seen["start_date"] == "2022-06-15"
    assert seen["end_date"] == "2022-06-20"
    assert "past_days" not in seen
    assert "forecast_days" not in seen
