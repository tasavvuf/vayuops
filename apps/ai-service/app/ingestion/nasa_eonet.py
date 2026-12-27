"""NASA EONET v3 client for currently open natural and satellite hazard events.

Endpoint: https://eonet.gsfc.nasa.gov/api/v3/events?status=open
v3 returns GeoJSON-style geometry entries (Point and Polygon). The deprecated
v2.1 API is not used anywhere in VayuOps.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from datetime import UTC, datetime
from typing import Any, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from app.config import Settings, get_settings
from app.ingestion.geo import geometry_distance_km, normalize_point, normalize_polygon
from app.ingestion.http import UpstreamError, request_json_with_retries

logger = logging.getLogger(__name__)


def _to_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


class EonetCategory(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str | None = None
    title: str


class EonetSource(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str | None = None
    url: str | None = None


class EonetGeometry(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    type: str
    coordinates: Any = None
    date: datetime | None = None
    magnitude_value: float | None = Field(default=None, alias="magnitudeValue")
    magnitude_unit: str | None = Field(default=None, alias="magnitudeUnit")

    @field_validator("date", mode="after")
    @classmethod
    def _normalize_date(cls, value: datetime | None) -> datetime | None:
        return _to_utc(value)


class EonetEvent(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    title: str | None = None
    description: str | None = None
    link: str | None = None
    closed: datetime | None = None
    categories: list[EonetCategory] = Field(default_factory=list)
    sources: list[EonetSource] = Field(default_factory=list)
    geometry: list[EonetGeometry] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _non_empty_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("event id is empty")
        return cleaned

    @field_validator("closed", mode="after")
    @classmethod
    def _normalize_closed(cls, value: datetime | None) -> datetime | None:
        return _to_utc(value)


class EonetEnvelope(BaseModel):
    """Only validates the top-level list; individual events fail soft."""

    model_config = ConfigDict(extra="ignore")

    events: list[dict[str, Any]]


class NormalizedHazard(BaseModel):
    external_id: str
    source: Literal["nasa_eonet"] = "nasa_eonet"
    category: str
    title: str | None = None
    severity: int | None = None
    geometry: dict[str, Any]
    occurred_at: datetime
    closed_at: datetime | None = None
    source_url: str | None = None
    raw_payload: dict[str, Any]


class EonetSkipped(BaseModel):
    external_id: str
    reason: str


class EonetParseResult(BaseModel):
    hazards: list[NormalizedHazard] = Field(default_factory=list)
    skipped: list[EonetSkipped] = Field(default_factory=list)


def _normalize_geometry(entry: EonetGeometry) -> dict[str, Any] | None:
    if entry.type == "Point":
        return {"type": "Point", "coordinates": normalize_point(entry.coordinates)}
    if entry.type == "Polygon":
        return {"type": "Polygon", "coordinates": normalize_polygon(entry.coordinates)}
    return None


def parse_eonet_event(raw: dict[str, Any]) -> NormalizedHazard:
    """Convert one EONET v3 event to a stored hazard, using its newest usable geometry."""

    event = EonetEvent.model_validate(raw)
    dated = [entry for entry in event.geometry if entry.date is not None]
    dated.sort(key=lambda entry: entry.date, reverse=True)  # type: ignore[arg-type,return-value]

    chosen_geometry: dict[str, Any] | None = None
    chosen_date: datetime | None = None
    last_geometry_error = "no dated geometry entries"
    for entry in dated:
        try:
            normalized = _normalize_geometry(entry)
        except ValueError as exc:
            last_geometry_error = str(exc)
            logger.debug("skipping geometry on %s: %s", event.id, exc)
            continue
        if normalized is None:
            last_geometry_error = f"unsupported geometry type {entry.type!r}"
            continue
        normalized["date"] = entry.date.isoformat().replace("+00:00", "Z")  # type: ignore[union-attr]
        chosen_geometry = normalized
        chosen_date = entry.date
        break

    if chosen_geometry is None or chosen_date is None:
        raise ValueError(last_geometry_error)

    category = event.categories[0].title if event.categories else "unknown"
    source_url = event.link or next((item.url for item in event.sources if item.url), None)

    return NormalizedHazard(
        external_id=event.id,
        category=category,
        title=event.title,
        severity=None,
        geometry=chosen_geometry,
        occurred_at=chosen_date,
        closed_at=event.closed,
        source_url=source_url,
        raw_payload=raw,
    )


def parse_eonet_payload(payload: dict[str, Any]) -> EonetParseResult:
    """Parse an EONET v3 /events response. Bad events are skipped with a reason."""

    envelope = EonetEnvelope.model_validate(payload)
    result = EonetParseResult()
    for raw_event in envelope.events:
        fallback_id = str(raw_event.get("id") or "unknown")
        try:
            hazard = parse_eonet_event(raw_event)
        except ValidationError as exc:
            first = exc.errors()[0]
            reason = f"invalid event: {first.get('msg', 'validation error')}"
            logger.warning("skipping EONET event %s: %s", fallback_id, reason)
            result.skipped.append(EonetSkipped(external_id=fallback_id, reason=reason))
            continue
        except ValueError as exc:
            logger.warning("skipping EONET event %s: %s", fallback_id, exc)
            result.skipped.append(EonetSkipped(external_id=fallback_id, reason=str(exc)))
            continue
        result.hazards.append(hazard)
    return result


def site_distance_km(lat: float, lon: float, hazard: NormalizedHazard) -> float:
    """Distance from a site coordinate to a hazard's normalized geometry."""

    return geometry_distance_km(
        lat,
        lon,
        hazard.geometry["type"],
        hazard.geometry["coordinates"],
    )


def distances_to_sites(
    hazard: NormalizedHazard,
    sites: Sequence[Mapping[str, Any]],
) -> dict[str, float]:
    """Map each site id to its distance in km from the hazard geometry."""

    distances: dict[str, float] = {}
    for site in sites:
        site_id = site.get("id")
        if not site_id:
            continue
        distances[str(site_id)] = site_distance_km(
            float(site["lat"]),
            float(site["lon"]),
            hazard,
        )
    return distances


async def fetch_open_events(
    client: httpx.AsyncClient,
    *,
    settings: Settings | None = None,
    limit: int = 200,
    timeout: float | None = None,
    max_retries: int | None = None,
    backoff_base_seconds: float | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> EonetParseResult:
    """Fetch currently open EONET v3 events and parse the usable ones."""

    if limit < 1:
        raise ValueError("limit must be at least 1")

    cfg = settings or get_settings()
    payload = await request_json_with_retries(
        client,
        cfg.eonet_events_url,
        params={"status": "open", "limit": limit},
        source="nasa_eonet",
        timeout=cfg.ingest_timeout_seconds if timeout is None else timeout,
        max_retries=cfg.ingest_max_retries if max_retries is None else max_retries,
        backoff_base_seconds=(
            cfg.http_backoff_base_seconds if backoff_base_seconds is None else backoff_base_seconds
        ),
        sleep=sleep,
    )
    try:
        return parse_eonet_payload(payload)
    except ValidationError as exc:
        first = exc.errors()[0]
        location = ".".join(str(part) for part in first.get("loc", ()))
        raise UpstreamError(
            "nasa_eonet",
            f"payload failed validation at {location}: {first.get('msg', 'invalid')}",
        ) from exc
