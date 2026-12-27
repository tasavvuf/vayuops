"""Small HTTP helper with timeout handling and exponential backoff."""

from __future__ import annotations

import asyncio
import logging
import random
from collections.abc import Awaitable, Callable
from typing import Any

import httpx

logger = logging.getLogger(__name__)

RETRYABLE_STATUS_CODES = frozenset({408, 425, 429, 500, 502, 503, 504})


class UpstreamError(RuntimeError):
    """Raised when an upstream weather or hazard API cannot be read."""

    def __init__(
        self,
        source: str,
        message: str,
        *,
        status_code: int | None = None,
        attempts: int | None = None,
    ) -> None:
        super().__init__(f"{source}: {message}")
        self.source = source
        self.message = message
        self.status_code = status_code
        self.attempts = attempts


async def request_json_with_retries(
    client: httpx.AsyncClient,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    source: str,
    timeout: float = 20.0,
    max_retries: int = 3,
    backoff_base_seconds: float = 0.5,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> dict[str, Any]:
    """GET a JSON object, retrying timeouts, transport errors, and transient statuses.

    Non-retryable 4xx responses fail immediately. Every exhausted retry budget raises
    UpstreamError with the last status code and attempt count so callers can report it.
    """

    attempts = max(1, max_retries + 1)
    last_error = "no attempt made"
    last_status: int | None = None

    for attempt in range(1, attempts + 1):
        if attempt > 1:
            delay = backoff_base_seconds * (2 ** (attempt - 2))
            if delay > 0:
                delay += random.uniform(0, 0.25 * delay)
            await sleep(delay)

        try:
            response = await client.get(url, params=params, timeout=timeout)
        except httpx.TimeoutException:
            last_error = f"timeout after {timeout}s"
            last_status = None
            logger.warning(
                "%s timeout (attempt %d/%d)", source, attempt, attempts
            )
            continue
        except httpx.TransportError as exc:
            last_error = f"transport error: {exc}"
            last_status = None
            logger.warning(
                "%s transport error (attempt %d/%d): %s",
                source,
                attempt,
                attempts,
                exc,
            )
            continue

        last_status = response.status_code

        if response.status_code in RETRYABLE_STATUS_CODES:
            last_error = f"http {response.status_code}"
            logger.warning(
                "%s returned %d (attempt %d/%d)",
                source,
                response.status_code,
                attempt,
                attempts,
            )
            continue

        if response.status_code >= 400:
            snippet = response.text[:200].replace("\n", " ")
            raise UpstreamError(
                source,
                f"http {response.status_code}: {snippet}",
                status_code=response.status_code,
                attempts=attempt,
            )

        try:
            payload = response.json()
        except ValueError as exc:
            raise UpstreamError(
                source,
                f"response was not valid JSON: {exc}",
                status_code=response.status_code,
                attempts=attempt,
            ) from exc

        if not isinstance(payload, dict):
            raise UpstreamError(
                source,
                f"expected a JSON object, got {type(payload).__name__}",
                status_code=response.status_code,
                attempts=attempt,
            )
        return payload

    raise UpstreamError(
        source,
        f"request failed after {attempts} attempts: {last_error}",
        status_code=last_status,
        attempts=attempts,
    )
