"""High-level ingestion flows used by the API and the CLI."""

from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import httpx

from app.config import Settings
from app.ingestion.http import UpstreamError
from app.ingestion.nasa_eonet import distances_to_sites, fetch_open_events
from app.ingestion.open_meteo import fetch_live_forecast
from app.schemas import (
    HazardOut,
    IngestHazardsResponse,
    IngestWeatherResponse,
    NearestSiteOut,
    SiteIngestResult,
)
from app.store import Store

logger = logging.getLogger(__name__)


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def ingest_weather_for_sites(
    store: Store,
    settings: Settings,
    *,
    site_ids: list[str] | None = None,
    hours: int = 48,
    past_days: int = 1,
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> IngestWeatherResponse:
    """Fetch the live Open-Meteo forecast for each site and upsert snapshots.

    Per-site upstream failures are recorded in the result list instead of aborting
    the whole batch. Unknown site ids raise LookupError before any network call.
    """

    if not 1 <= hours <= 96:
        raise ValueError("hours must be between 1 and 96")
    if not 0 <= past_days <= 2:
        raise ValueError("past_days must be between 0 and 2")

    sites = store.list_sites()
    if site_ids:
        wanted = set(site_ids)
        known = {site["id"] for site in sites}
        missing = sorted(wanted - known)
        if missing:
            raise LookupError(f"unknown site ids: {', '.join(missing)}")
        sites = [site for site in sites if site["id"] in wanted]

    results: list[SiteIngestResult] = []
    if not sites:
        return IngestWeatherResponse(
            sites_attempted=0,
            sites_succeeded=0,
            snapshots_upserted=0,
            results=[],
        )

    reference = (now or _utc_now()).astimezone(UTC)
    now_floor = reference.replace(minute=0, second=0, microsecond=0)
    # Open-Meteo counts forecast days from UTC midnight, so today's remaining hours
    # have to be added before dividing by 24.
    forecast_days = min(16, max(1, math.ceil((hours + now_floor.hour) / 24)))
    window_start = now_floor - timedelta(hours=24 * past_days)
    window_end = now_floor + timedelta(hours=hours)

    owns_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=settings.ingest_timeout_seconds)

    try:
        for site in sites:
            try:
                bundle = await fetch_live_forecast(
                    client,
                    latitude=site["lat"],
                    longitude=site["lon"],
                    forecast_days=forecast_days,
                    past_days=past_days,
                    settings=settings,
                    sleep=sleep,
                )
                rows = [
                    observation.model_dump()
                    for observation in bundle.hourly
                    if window_start <= observation.observed_at <= window_end
                ]
                if not rows:
                    raise UpstreamError(
                        "open_meteo",
                        "response contained no hours inside the requested window",
                    )
                upserted = store.upsert_weather_snapshots(site["id"], rows)
                results.append(
                    SiteIngestResult(
                        site_id=site["id"],
                        site_name=site["name"],
                        fetched=len(rows),
                        upserted=upserted,
                        first_observed_at=rows[0]["observed_at"],
                        last_observed_at=rows[-1]["observed_at"],
                        error=None,
                    )
                )
            except (UpstreamError, ValueError) as exc:
                logger.warning("weather ingestion failed for %s: %s", site["name"], exc)
                results.append(
                    SiteIngestResult(
                        site_id=site["id"],
                        site_name=site["name"],
                        error=str(exc),
                    )
                )
    finally:
        if owns_client:
            await client.aclose()

    succeeded = sum(1 for item in results if item.error is None)
    return IngestWeatherResponse(
        sites_attempted=len(sites),
        sites_succeeded=succeeded,
        snapshots_upserted=sum(item.upserted for item in results),
        results=results,
    )


async def ingest_open_hazards(
    store: Store,
    settings: Settings,
    *,
    limit: int = 200,
    client: httpx.AsyncClient | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> IngestHazardsResponse:
    """Fetch open NASA EONET v3 events, upsert them, and store site distances."""

    owns_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=settings.ingest_timeout_seconds)

    try:
        parsed = await fetch_open_events(
            client,
            settings=settings,
            limit=limit,
            sleep=sleep,
        )
    finally:
        if owns_client:
            await client.aclose()

    sites = store.list_sites()
    site_names = {site["id"]: site["name"] for site in sites}
    ingested_at = _utc_now()

    upserted = 0
    site_impacts = 0
    hazards_out: list[HazardOut] = []
    for hazard in parsed.hazards:
        distances = distances_to_sites(hazard, sites)
        hazard_id = store.upsert_hazard(hazard.model_dump(), distances)
        upserted += 1
        site_impacts += len(distances)

        nearest: NearestSiteOut | None = None
        if distances:
            nearest_id, nearest_distance = min(distances.items(), key=lambda item: item[1])
            nearest = NearestSiteOut(
                site_id=nearest_id,
                site_name=site_names.get(nearest_id, "unknown"),
                distance_km=nearest_distance,
            )
        hazards_out.append(
            HazardOut(
                id=hazard_id,
                source=hazard.source,
                external_id=hazard.external_id,
                category=hazard.category,
                title=hazard.title,
                severity=hazard.severity,
                geometry=hazard.geometry,
                occurred_at=hazard.occurred_at,
                closed_at=hazard.closed_at,
                source_url=hazard.source_url,
                ingested_at=ingested_at,
                nearest_site=nearest,
            )
        )

    return IngestHazardsResponse(
        fetched=len(parsed.hazards) + len(parsed.skipped),
        parsed=len(parsed.hazards),
        upserted=upserted,
        skipped=len(parsed.skipped),
        site_impacts=site_impacts,
        hazards=hazards_out,
    )
