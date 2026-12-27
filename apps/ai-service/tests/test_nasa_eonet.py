import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from app.config import Settings
from app.ingestion.http import UpstreamError
from app.ingestion.nasa_eonet import (
    distances_to_sites,
    fetch_open_events,
    parse_eonet_payload,
    site_distance_km,
)

FIXTURES = Path(__file__).parent / "fixtures"


def _fixture() -> dict:
    return json.loads((FIXTURES / "eonet_v3_open.json").read_text())


async def _no_sleep(_: float) -> None:
    return None


def test_parse_fixture_extracts_open_point_and_polygon_events() -> None:
    result = parse_eonet_payload(_fixture())
    ids = [hazard.external_id for hazard in result.hazards]
    assert ids == ["EONET_27376", "EONET_27433"]

    cyclone = result.hazards[0]
    assert cyclone.category == "Severe Storms"
    assert cyclone.geometry["type"] == "Point"
    assert len(cyclone.geometry["coordinates"]) == 2
    # Newest geometry entry wins: 2026-12-25T06:00:00Z in the fixture.
    assert cyclone.occurred_at == datetime(2026, 12, 25, 6, 0, tzinfo=UTC)
    assert cyclone.closed_at is None
    assert cyclone.severity is None
    assert cyclone.source_url == "https://eonet.gsfc.nasa.gov/api/v3/events/EONET_27376"
    assert cyclone.raw_payload["id"] == "EONET_27376"

    flood = result.hazards[1]
    assert flood.category == "Floods"
    assert flood.geometry["type"] == "Polygon"
    ring = flood.geometry["coordinates"][0]
    assert len(ring) >= 4
    assert ring[0] == ring[-1]
    assert all(isinstance(value, float) for point in ring for value in point)
    assert flood.occurred_at == datetime(2026, 12, 18, 20, 0, tzinfo=UTC)
    assert flood.closed_at == datetime(2026, 12, 20, 0, 0, tzinfo=UTC)


def test_parse_fixture_skips_malformed_and_unsupported_events() -> None:
    result = parse_eonet_payload(_fixture())
    skipped = {item.external_id: item.reason for item in result.skipped}
    assert set(skipped) == {"EONET_TEST_BAD", "EONET_TEST_LINE"}
    assert "unsupported geometry" in skipped["EONET_TEST_LINE"]
    assert skipped["EONET_TEST_BAD"]


def test_parse_falls_back_to_older_valid_geometry() -> None:
    event = _fixture()["events"][2]  # newest entry is a two-point ring, next has lon 999
    event["geometry"].append(
        {
            "type": "Point",
            "date": "2026-12-16T00:00:00Z",
            "coordinates": [69.7, 22.75],
            "magnitudeValue": None,
            "magnitudeUnit": None,
        }
    )
    parsed = parse_eonet_payload({"events": [event]})
    assert len(parsed.hazards) == 1
    hazard = parsed.hazards[0]
    assert hazard.geometry["type"] == "Point"
    assert hazard.geometry["coordinates"] == [69.7, 22.75]
    assert hazard.occurred_at == datetime(2026, 12, 16, 0, 0, tzinfo=UTC)
    assert parsed.skipped == []


def test_event_without_categories_gets_unknown_category() -> None:
    event = {
        "id": "EONET_MIN",
        "geometry": [
            {
                "type": "Point",
                "date": "2026-01-01T00:00:00Z",
                "coordinates": [69.7, 22.75],
            }
        ],
    }
    parsed = parse_eonet_payload({"events": [event]})
    assert parsed.hazards[0].category == "unknown"
    assert parsed.hazards[0].title is None


def test_point_distance_is_haversine_compatible() -> None:
    result = parse_eonet_payload(_fixture())
    cyclone = result.hazards[0]
    site = {"id": "s1", "lat": 22.752955, "lon": 69.6847193}
    far = site_distance_km(site["lat"], site["lon"], cyclone)
    assert far > 5000
    assert distances_to_sites(cyclone, [site])["s1"] == far


def test_polygon_distance_is_zero_inside_footprint() -> None:
    result = parse_eonet_payload(_fixture())
    flood = result.hazards[1]
    ring = flood.geometry["coordinates"][0]
    # Average the ring vertices to find a point inside, then shrink toward the first vertex.
    centroid_lon = sum(point[0] for point in ring[:-1]) / (len(ring) - 1)
    centroid_lat = sum(point[1] for point in ring[:-1]) / (len(ring) - 1)
    assert site_distance_km(centroid_lat, centroid_lon, flood) == 0.0
    assert site_distance_km(22.752955, 69.6847193, flood) > 5000


def test_fetch_open_events_calls_v3_with_status_open() -> None:
    seen: dict[str, str] = {}
    requested_url = ""

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal requested_url
        requested_url = str(request.url.copy_with(query=None))
        seen.update(dict(request.url.params))
        return httpx.Response(200, json=_fixture())

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await fetch_open_events(
                client,
                settings=Settings(_env_file=None),
                limit=75,
                max_retries=0,
                sleep=_no_sleep,
            )

    result = asyncio.run(run())
    assert requested_url == "https://eonet.gsfc.nasa.gov/api/v3/events"
    assert seen == {"status": "open", "limit": "75"}
    assert len(result.hazards) == 2


def test_fetch_open_events_rejects_bad_envelope() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"events": "not-a-list"})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await fetch_open_events(
                client,
                settings=Settings(_env_file=None),
                max_retries=0,
                sleep=_no_sleep,
            )

    with pytest.raises(UpstreamError, match="events"):
        asyncio.run(run())


def test_fetch_open_events_rejects_bad_limit() -> None:
    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: httpx.Response(200, json={"events": []}))
        ) as client:
            await fetch_open_events(client, limit=0)

    with pytest.raises(ValueError, match="limit"):
        asyncio.run(run())
