"""Resolve the trailing weather window for a site before risk scoring.

The model expects an 18-hour hourly window ending at ``t`` (12 hours of active
window plus 6 hours of context). ``load_site_window`` prefers snapshots already
in the store. When the store does not cover every hour from ``t - 17h`` through
``t``, it fetches the live Open-Meteo forecast (including one past day) and
stores it so the next call within the same hour hits the database.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from app.config import Settings
from app.ingestion.http import UpstreamError
from app.ingestion.open_meteo import fetch_live_forecast
from app.ml.features import FEATURE_ROWS
from app.store import Store


def utc_hour(moment: datetime | None = None) -> datetime:
    reference = moment or datetime.now(UTC)
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=UTC)
    return reference.astimezone(UTC).replace(minute=0, second=0, microsecond=0)


def has_trailing_window(rows: list[dict[str, Any]], now_floor: datetime) -> bool:
    """True when every hour from ``now_floor - 17h`` through ``now_floor`` exists."""

    stamps = {
        utc_hour(row["observed_at"])
        for row in rows
        if isinstance(row.get("observed_at"), datetime)
        and utc_hour(row["observed_at"]) <= now_floor
    }
    return all(now_floor - timedelta(hours=offset) in stamps for offset in range(FEATURE_ROWS))


async def load_site_window(
    store: Store,
    settings: Settings,
    site: Mapping[str, Any],
    *,
    now: datetime | None = None,
    client: httpx.AsyncClient | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> tuple[list[dict[str, Any]], str]:
    """Return hourly rows ending at the current UTC hour plus their origin.

    The origin is ``"stored"`` when snapshots already cover the window, or
    ``"open_meteo"`` when a live fetch filled the gap. Rows from the future
    (forecast hours after the current hour) are excluded from scoring.
    """

    now_floor = utc_hour(now)
    stored = store.list_weather_snapshots(site["id"], limit=500, end=now_floor)
    if has_trailing_window(stored, now_floor):
        return stored, "stored"

    owns_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=settings.ingest_timeout_seconds)
    try:
        bundle = await fetch_live_forecast(
            client,
            latitude=site["lat"],
            longitude=site["lon"],
            forecast_days=1,
            past_days=1,
            settings=settings,
            sleep=sleep,
        )
    finally:
        if owns_client:
            await client.aclose()

    fetched = [observation.model_dump() for observation in bundle.hourly]
    trailing = [row for row in fetched if utc_hour(row["observed_at"]) <= now_floor]
    if not has_trailing_window(trailing, now_floor):
        raise UpstreamError(
            "open_meteo",
            "live forecast did not cover the trailing 18 hours",
        )
    store.upsert_weather_snapshots(site["id"], fetched)
    return trailing, "open_meteo"


def persist_prediction(store: Store, site_id: str, result: Mapping[str, Any]) -> str:
    """Store a predictor result under a site and return the prediction id."""

    return store.insert_risk_prediction(
        {
            "site_id": site_id,
            "model_version": result["model_version"],
            "pytorch_score": result["pytorch_score"],
            "rule_baseline_score": result["rule_baseline_score"],
            "risk_class": result["risk_class"],
            "confidence": result["confidence"],
            "features": result["features"],
            "top_contributing_features": result["top_contributing_features"],
            "window_end": result["window_end"],
        }
    )
