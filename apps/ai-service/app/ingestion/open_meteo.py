"""Open-Meteo forecast and historical-forecast archive client.

Live endpoint: https://open-meteo.com/en/docs
Historical forecast archive (2022 onward): https://open-meteo.com/en/docs/historical-forecast-api
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime
from typing import Any, Literal

import httpx
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from app.config import Settings, get_settings
from app.ingestion.http import UpstreamError, request_json_with_retries

HOURLY_VARIABLES: tuple[str, ...] = (
    "temperature_2m",
    "precipitation",
    "weather_code",
    "surface_pressure",
    "visibility",
    "wind_speed_10m",
    "wind_gusts_10m",
)
HOURLY_PARAM = ",".join(HOURLY_VARIABLES)
HISTORICAL_MIN_DATE = date(2022, 1, 1)


def _to_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


class OpenMeteoHourly(BaseModel):
    """Hourly arrays as returned by Open-Meteo. Every array must match `time`."""

    model_config = ConfigDict(extra="ignore")

    time: list[datetime]
    temperature_2m: list[float | None]
    precipitation: list[float | None]
    weather_code: list[int | None]
    surface_pressure: list[float | None]
    visibility: list[float | None]
    wind_speed_10m: list[float | None]
    wind_gusts_10m: list[float | None]

    @field_validator("time")
    @classmethod
    def _normalize_timestamps(cls, values: list[datetime]) -> list[datetime]:
        return [_to_utc(value) for value in values]


class OpenMeteoPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")

    latitude: float
    longitude: float
    utc_offset_seconds: int = 0
    timezone: str = "UTC"
    hourly_units: dict[str, str] = Field(default_factory=dict)
    hourly: OpenMeteoHourly

    @model_validator(mode="after")
    def _check_shape(self) -> OpenMeteoPayload:
        if self.utc_offset_seconds != 0:
            raise ValueError(
                "Open-Meteo payload must be requested with timezone=UTC; "
                f"got utc_offset_seconds={self.utc_offset_seconds}"
            )
        expected = len(self.hourly.time)
        if expected == 0:
            raise ValueError("Open-Meteo payload has no hourly rows")
        for name in HOURLY_VARIABLES:
            actual = len(getattr(self.hourly, name))
            if actual != expected:
                raise ValueError(
                    f"hourly.{name} has {actual} values but hourly.time has {expected}"
                )
        return self


class WeatherObservation(BaseModel):
    """One normalized hourly observation, ready for storage or feature prep."""

    observed_at: datetime
    temp_c: float | None
    wind_kmh: float | None
    wind_gust_kmh: float | None
    precip_mm: float | None
    pressure_hpa: float | None
    visibility_m: float | None
    weather_code: int | None
    raw: dict[str, Any] = Field(default_factory=dict)

    @field_validator("observed_at", mode="after")
    @classmethod
    def _ensure_utc(cls, value: datetime) -> datetime:
        return _to_utc(value)


class ForecastBundle(BaseModel):
    latitude: float
    longitude: float
    source: Literal["open_meteo", "open_meteo_historical"]
    timezone: str = "UTC"
    utc_offset_seconds: int = 0
    units: dict[str, str] = Field(default_factory=dict)
    hourly: list[WeatherObservation]


def parse_open_meteo_payload(
    payload: dict[str, Any],
    *,
    source: Literal["open_meteo", "open_meteo_historical"] = "open_meteo",
) -> ForecastBundle:
    """Validate a raw Open-Meteo response and normalize it to UTC rows."""

    parsed = OpenMeteoPayload.model_validate(payload)
    raw_hourly = payload.get("hourly", {})
    raw_times = raw_hourly.get("time", [])

    rows: list[WeatherObservation] = []
    for index, observed_at in enumerate(parsed.hourly.time):
        raw_row: dict[str, Any] = {"time": raw_times[index] if index < len(raw_times) else None}
        for name in HOURLY_VARIABLES:
            raw_row[name] = raw_hourly.get(name, [])[index]
        rows.append(
            WeatherObservation(
                observed_at=observed_at,
                temp_c=parsed.hourly.temperature_2m[index],
                wind_kmh=parsed.hourly.wind_speed_10m[index],
                wind_gust_kmh=parsed.hourly.wind_gusts_10m[index],
                precip_mm=parsed.hourly.precipitation[index],
                pressure_hpa=parsed.hourly.surface_pressure[index],
                visibility_m=parsed.hourly.visibility[index],
                weather_code=parsed.hourly.weather_code[index],
                raw=raw_row,
            )
        )

    rows.sort(key=lambda row: row.observed_at)
    return ForecastBundle(
        latitude=parsed.latitude,
        longitude=parsed.longitude,
        source=source,
        timezone="UTC",
        utc_offset_seconds=0,
        units=parsed.hourly_units,
        hourly=rows,
    )


async def fetch_live_forecast(
    client: httpx.AsyncClient,
    *,
    latitude: float,
    longitude: float,
    forecast_days: int = 3,
    past_days: int = 1,
    settings: Settings | None = None,
    timeout: float | None = None,
    max_retries: int | None = None,
    backoff_base_seconds: float | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> ForecastBundle:
    """Fetch the live hourly forecast (plus recent past hours) for a coordinate."""

    if not 1 <= forecast_days <= 16:
        raise ValueError("forecast_days must be between 1 and 16")
    if not 0 <= past_days <= 92:
        raise ValueError("past_days must be between 0 and 92")

    cfg = settings or get_settings()
    params: dict[str, Any] = {
        "latitude": latitude,
        "longitude": longitude,
        "hourly": HOURLY_PARAM,
        "timezone": "UTC",
        "wind_speed_unit": "kmh",
        "past_days": past_days,
        "forecast_days": forecast_days,
    }
    payload = await request_json_with_retries(
        client,
        cfg.open_meteo_forecast_url,
        params=params,
        source="open_meteo",
        timeout=cfg.ingest_timeout_seconds if timeout is None else timeout,
        max_retries=cfg.ingest_max_retries if max_retries is None else max_retries,
        backoff_base_seconds=(
            cfg.http_backoff_base_seconds if backoff_base_seconds is None else backoff_base_seconds
        ),
        sleep=sleep,
    )
    try:
        return parse_open_meteo_payload(payload, source="open_meteo")
    except ValidationError as exc:
        first = exc.errors()[0]
        location = ".".join(str(part) for part in first.get("loc", ()))
        raise UpstreamError(
            "open_meteo",
            f"payload failed validation at {location}: {first.get('msg', 'invalid')}",
        ) from exc


async def fetch_historical_forecast(
    client: httpx.AsyncClient,
    *,
    latitude: float,
    longitude: float,
    start_date: date,
    end_date: date,
    settings: Settings | None = None,
    timeout: float | None = None,
    max_retries: int | None = None,
    backoff_base_seconds: float | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> ForecastBundle:
    """Fetch archived hourly forecast runs from the 2022+ historical forecast API."""

    if start_date < HISTORICAL_MIN_DATE:
        raise ValueError(
            f"start_date must be on or after {HISTORICAL_MIN_DATE.isoformat()} "
            "(earliest date in the historical forecast archive)"
        )
    if end_date < start_date:
        raise ValueError("end_date must be on or after start_date")

    cfg = settings or get_settings()
    params: dict[str, Any] = {
        "latitude": latitude,
        "longitude": longitude,
        "hourly": HOURLY_PARAM,
        "timezone": "UTC",
        "wind_speed_unit": "kmh",
        "start_date": start_date.isoformat(),
        "end_date": end_date.isoformat(),
    }
    payload = await request_json_with_retries(
        client,
        cfg.open_meteo_historical_url,
        params=params,
        source="open_meteo_historical",
        timeout=cfg.ingest_timeout_seconds if timeout is None else timeout,
        max_retries=cfg.ingest_max_retries if max_retries is None else max_retries,
        backoff_base_seconds=(
            cfg.http_backoff_base_seconds if backoff_base_seconds is None else backoff_base_seconds
        ),
        sleep=sleep,
    )
    try:
        return parse_open_meteo_payload(payload, source="open_meteo_historical")
    except ValidationError as exc:
        first = exc.errors()[0]
        location = ".".join(str(part) for part in first.get("loc", ()))
        raise UpstreamError(
            "open_meteo_historical",
            f"payload failed validation at {location}: {first.get('msg', 'invalid')}",
        ) from exc
