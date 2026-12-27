import asyncio

import httpx
import pytest

from app.ingestion.http import UpstreamError, request_json_with_retries


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def _no_sleep(_: float) -> None:
    return None


def test_retries_transient_statuses_then_succeeds() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(503, text="upstream down")
        if calls["n"] == 2:
            return httpx.Response(429, text="slow down")
        return httpx.Response(200, json={"ok": True})

    async def run():
        async with _client(handler) as client:
            return await request_json_with_retries(
                client,
                "https://example.test/data",
                source="test",
                max_retries=2,
                backoff_base_seconds=0,
                sleep=_no_sleep,
            )

    assert asyncio.run(run()) == {"ok": True}
    assert calls["n"] == 3


def test_does_not_retry_client_errors() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(400, text="bad request")

    async def run():
        async with _client(handler) as client:
            await request_json_with_retries(
                client,
                "https://example.test/data",
                source="test",
                max_retries=3,
                backoff_base_seconds=0,
                sleep=_no_sleep,
            )

    with pytest.raises(UpstreamError) as exc_info:
        asyncio.run(run())
    assert calls["n"] == 1
    assert exc_info.value.status_code == 400
    assert exc_info.value.attempts == 1


def test_retries_timeouts_and_reports_attempts() -> None:
    calls = {"n": 0}
    delays: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        raise httpx.ReadTimeout("timed out", request=request)

    async def capture_sleep(seconds: float) -> None:
        delays.append(seconds)

    async def run():
        async with _client(handler) as client:
            await request_json_with_retries(
                client,
                "https://example.test/data",
                source="open_meteo",
                max_retries=2,
                backoff_base_seconds=0.5,
                sleep=capture_sleep,
            )

    with pytest.raises(UpstreamError) as exc_info:
        asyncio.run(run())
    assert calls["n"] == 3
    assert exc_info.value.attempts == 3
    assert exc_info.value.source == "open_meteo"
    assert "timeout" in exc_info.value.message
    # Backoff grows 0.5s then 1.0s (plus up to 25 percent jitter).
    assert len(delays) == 2
    assert 0.5 <= delays[0] <= 0.625
    assert 1.0 <= delays[1] <= 1.25


def test_rejects_non_object_json() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[1, 2, 3])

    async def run():
        async with _client(handler) as client:
            await request_json_with_retries(
                client,
                "https://example.test/data",
                source="test",
                max_retries=0,
                sleep=_no_sleep,
            )

    with pytest.raises(UpstreamError):
        asyncio.run(run())
