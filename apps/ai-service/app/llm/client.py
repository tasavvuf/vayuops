"""Hosted LLM client with structured output, JSON repair retry, and fallback.

Gemini is the primary provider through the official ``google-genai`` SDK and
OpenAI is the optional fallback through ``openai``. Calls stream responses so
time-to-first-token is measured; token counts come from provider usage
metadata. No API key is ever logged.

One automatic JSON repair retry runs when a response fails Pydantic validation.
Fallback to the secondary provider happens only on timeout, HTTP 429, or a
schema failure that survives the repair retry. Other provider errors surface
immediately instead of being hidden behind a second provider.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ValidationError

from app.config import Settings
from app.llm.pricing import Provider, estimate_cost_usd

logger = logging.getLogger(__name__)

ProviderErrorKind = Literal[
    "timeout",
    "rate_limit",
    "schema_failure",
    "unavailable",
    "auth",
    "provider_error",
    "missing_usage",
]
FALLBACK_KINDS: frozenset[str] = frozenset({"timeout", "rate_limit", "schema_failure"})
EventHook = Callable[[dict[str, Any]], None]


class LLMError(RuntimeError):
    """Base class for LLM client failures."""


class LLMUnavailableError(LLMError):
    """No hosted provider is configured or reachable."""


class LLMProviderError(LLMError):
    """A single provider call failed before producing parseable output."""

    def __init__(
        self,
        message: str,
        *,
        provider: str,
        model: str,
        kind: ProviderErrorKind,
        status_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.provider = provider
        self.model = model
        self.kind = kind
        self.status_code = status_code


class LLMSchemaError(LLMError):
    """Structured output stayed invalid after the automatic repair retry."""

    def __init__(
        self,
        message: str,
        *,
        provider: str,
        model: str,
        retries: int,
        last_error: str,
    ) -> None:
        super().__init__(message)
        self.provider = provider
        self.model = model
        self.kind: ProviderErrorKind = "schema_failure"
        self.retries = retries
        self.last_error = last_error


class LLMAdapter(Protocol):
    provider: Provider
    model: str

    async def generate(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        schema: type[BaseModel],
    ) -> ProviderResponse: ...


@dataclass(frozen=True)
class ProviderResponse:
    text: str
    prompt_tokens: int
    completion_tokens: int
    ttft_ms: int


@dataclass(frozen=True)
class LLMResult[TModel: BaseModel]:
    output: TModel
    model_used: str
    provider: Provider
    prompt_tokens: int
    completion_tokens: int
    estimated_cost_usd: float
    ttft_ms: int
    total_latency_ms: int
    retry_count: int
    fallback_used: bool

    def meta(self) -> dict[str, Any]:
        return {
            "model_used": self.model_used,
            "provider": self.provider,
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
            "estimated_cost_usd": self.estimated_cost_usd,
            "ttft_ms": self.ttft_ms,
            "total_latency_ms": self.total_latency_ms,
            "retry_count": self.retry_count,
            "fallback_used": self.fallback_used,
        }


def _emit(hook: EventHook | None, event: dict[str, Any]) -> None:
    if hook is None:
        return
    try:
        hook(event)
    except Exception:  # pragma: no cover - trace hooks must not break calls
        logger.exception("llm trace hook failed")


def _status_code(exc: BaseException) -> int | None:
    for attr in ("status_code", "code"):
        value = getattr(exc, attr, None)
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.isdigit():
            return int(value)
    response = getattr(exc, "response", None)
    value = getattr(response, "status_code", None)
    if isinstance(value, int):
        return value
    return None


def classify_provider_exception(exc: BaseException) -> ProviderErrorKind:
    """Map SDK exceptions to the small set of fallback-relevant kinds."""

    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return "timeout"
    name = type(exc).__name__.lower()
    message = str(exc).lower()
    status = _status_code(exc)
    raw_status = getattr(exc, "status", None)
    status_text = str(raw_status).upper() if raw_status is not None else ""
    if status == 429 or "ratelimit" in name or "resourceexhausted" in name:
        return "rate_limit"
    if status_text in {"RESOURCE_EXHAUSTED", "429", "RATE_LIMIT_EXCEEDED"}:
        return "rate_limit"
    if "timeout" in name or "timed out" in message:
        return "timeout"
    if status == 401 or status == 403 or "auth" in name or "permission" in name:
        return "auth"
    if status is not None and status >= 500:
        return "unavailable"
    if "unavailable" in name or "connection" in name:
        return "unavailable"
    return "provider_error"


def _wrap_provider_error(exc: Exception, *, provider: str, model: str) -> LLMProviderError:
    kind = classify_provider_exception(exc)
    status = _status_code(exc)
    label = f"{provider}:{model}"
    if kind == "timeout":
        message = f"{label} timed out"
    elif kind == "rate_limit":
        message = f"{label} rate limited (HTTP {status or 429})"
    else:
        message = f"{label} failed ({kind}): {exc}"
    return LLMProviderError(message, provider=provider, model=model, kind=kind, status_code=status)


def _short_error(exc: BaseException, limit: int = 400) -> str:
    text = str(exc).replace("\n", " ").strip()
    if len(text) > limit:
        return text[:limit] + "..."
    return text


def parse_structured_response[TModel: BaseModel](
    text: str, schema: type[TModel]
) -> TModel:
    """Validate JSON text against a Pydantic model, stripping code fences only."""

    cleaned = (text or "").strip()
    if not cleaned:
        raise ValueError("model returned empty output")
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z0-9_-]*\s*\n?", "", cleaned)
        cleaned = re.sub(r"\n?```\s*$", "", cleaned).strip()
    try:
        return schema.model_validate_json(cleaned)
    except ValidationError:
        raise
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON: {exc}") from exc


def build_repair_prompt(*, original_user_prompt: str, bad_output: str, error: str) -> str:
    clipped = bad_output if len(bad_output) <= 4000 else bad_output[:4000] + "\n...[truncated]"
    return (
        f"{original_user_prompt}\n\n"
        "---\n"
        "Your previous response could not be parsed as the required JSON schema.\n"
        f"Validation error: {error}\n"
        f"Previous response:\n{clipped}\n\n"
        "Return only one valid JSON object that matches the schema. "
        "No markdown fences and no commentary."
    )


class GeminiAdapter:
    """Stream structured JSON from Gemini through the google-genai SDK."""

    provider: Provider = "gemini"

    def __init__(
        self,
        *,
        model: str,
        api_key: str,
        timeout_seconds: float = 30.0,
        max_output_tokens: int = 1500,
        temperature: float = 0.1,
        client: Any | None = None,
    ) -> None:
        self.model = model
        self._api_key = api_key
        self.timeout_seconds = timeout_seconds
        self.max_output_tokens = max_output_tokens
        self.temperature = temperature
        self._client = client

    def _get_client(self) -> Any:
        if self._client is None:
            from google import genai

            self._client = genai.Client(api_key=self._api_key)
        return self._client

    async def generate(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        schema: type[BaseModel],
    ) -> ProviderResponse:
        from google.genai import types

        client = self._get_client()
        config = types.GenerateContentConfig(
            system_instruction=system_prompt,
            temperature=self.temperature,
            max_output_tokens=self.max_output_tokens,
            response_mime_type="application/json",
            response_schema=schema,
        )
        started = time.perf_counter()
        first_token_at: float | None = None
        parts: list[str] = []
        usage: Any | None = None
        stream: Any = None
        try:
            async with asyncio.timeout(self.timeout_seconds):
                stream = client.aio.models.generate_content_stream(
                    model=self.model,
                    contents=user_prompt,
                    config=config,
                )
                if inspect.isawaitable(stream):
                    stream = await stream
                async for chunk in stream:
                    text = getattr(chunk, "text", None)
                    if text:
                        if first_token_at is None:
                            first_token_at = time.perf_counter()
                        parts.append(text)
                    chunk_usage = getattr(chunk, "usage_metadata", None)
                    if chunk_usage is not None:
                        usage = chunk_usage
        except LLMProviderError:
            raise
        except Exception as exc:
            raise _wrap_provider_error(exc, provider=self.provider, model=self.model) from exc
        finally:
            close = getattr(stream, "close", None)
            if close is not None:
                try:
                    result = close()
                    if inspect.isawaitable(result):
                        await result
                except Exception:  # pragma: no cover - best-effort stream cleanup
                    logger.debug("gemini stream close failed", exc_info=True)

        text = "".join(parts)
        if not text:
            raise LLMProviderError(
                f"gemini:{self.model} returned no text",
                provider=self.provider,
                model=self.model,
                kind="provider_error",
            )
        prompt_tokens = int(getattr(usage, "prompt_token_count", 0) or 0)
        completion_tokens = int(getattr(usage, "candidates_token_count", 0) or 0)
        if usage is None or (prompt_tokens == 0 and completion_tokens == 0):
            raise LLMProviderError(
                f"gemini:{self.model} response did not include token usage",
                provider=self.provider,
                model=self.model,
                kind="missing_usage",
            )
        first = first_token_at if first_token_at is not None else time.perf_counter()
        return ProviderResponse(
            text=text,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            ttft_ms=max(0, int(round((first - started) * 1000))),
        )


class OpenAIAdapter:
    """Stream JSON from OpenAI Chat Completions as the optional fallback."""

    provider: Provider = "openai"

    def __init__(
        self,
        *,
        model: str,
        api_key: str,
        timeout_seconds: float = 30.0,
        max_output_tokens: int = 1500,
        temperature: float = 0.1,
        client: Any | None = None,
    ) -> None:
        self.model = model
        self._api_key = api_key
        self.timeout_seconds = timeout_seconds
        self.max_output_tokens = max_output_tokens
        self.temperature = temperature
        self._client = client

    def _get_client(self) -> Any:
        if self._client is None:
            from openai import AsyncOpenAI

            # The SDK's own retries would multiply our bounded call budget.
            self._client = AsyncOpenAI(api_key=self._api_key, max_retries=0)
        return self._client

    async def generate(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        schema: type[BaseModel],
    ) -> ProviderResponse:
        schema_hint = json.dumps(schema.model_json_schema(), separators=(",", ":"))
        user_message = (
            f"{user_prompt}\n\n"
            "Return only a JSON object matching this JSON schema:\n"
            f"{schema_hint}"
        )
        client = self._get_client()
        started = time.perf_counter()
        first_token_at: float | None = None
        parts: list[str] = []
        usage: Any | None = None
        stream: Any = None
        try:
            async with asyncio.timeout(self.timeout_seconds):
                stream = await client.chat.completions.create(
                    model=self.model,
                    messages=[
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_message},
                    ],
                    response_format={"type": "json_object"},
                    temperature=self.temperature,
                    max_completion_tokens=self.max_output_tokens,
                    stream=True,
                    stream_options={"include_usage": True},
                )
                async for chunk in stream:
                    choices = getattr(chunk, "choices", None) or []
                    if choices:
                        delta = getattr(choices[0], "delta", None)
                        content = getattr(delta, "content", None) if delta is not None else None
                        if content:
                            if first_token_at is None:
                                first_token_at = time.perf_counter()
                            parts.append(content)
                    chunk_usage = getattr(chunk, "usage", None)
                    if chunk_usage is not None:
                        usage = chunk_usage
        except LLMProviderError:
            raise
        except Exception as exc:
            raise _wrap_provider_error(exc, provider=self.provider, model=self.model) from exc
        finally:
            close = getattr(stream, "close", None)
            if close is not None:
                try:
                    result = close()
                    if inspect.isawaitable(result):
                        await result
                except Exception:  # pragma: no cover - best-effort stream cleanup
                    logger.debug("openai stream close failed", exc_info=True)

        text = "".join(parts)
        if not text:
            raise LLMProviderError(
                f"openai:{self.model} returned no text",
                provider=self.provider,
                model=self.model,
                kind="provider_error",
            )
        prompt_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
        completion_tokens = int(getattr(usage, "completion_tokens", 0) or 0)
        if usage is None or (prompt_tokens == 0 and completion_tokens == 0):
            raise LLMProviderError(
                f"openai:{self.model} response did not include token usage",
                provider=self.provider,
                model=self.model,
                kind="missing_usage",
            )
        first = first_token_at if first_token_at is not None else time.perf_counter()
        return ProviderResponse(
            text=text,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            ttft_ms=max(0, int(round((first - started) * 1000))),
        )


class LLMClient:
    """Structured generation with one repair retry and selective fallback."""

    def __init__(
        self,
        primary: LLMAdapter | None,
        fallback: LLMAdapter | None = None,
        *,
        pricing_at: date | None = None,
    ) -> None:
        if primary is None and fallback is not None:
            primary, fallback = fallback, None
        self.primary = primary
        self.fallback = fallback
        self.pricing_at = pricing_at

    @property
    def configured(self) -> bool:
        return self.primary is not None

    async def generate_structured[TModel: BaseModel](
        self,
        *,
        schema: type[TModel],
        system_prompt: str,
        user_prompt: str,
        purpose: str = "llm_call",
        on_event: EventHook | None = None,
    ) -> LLMResult[TModel]:
        adapters: list[LLMAdapter] = []
        if self.primary is not None:
            adapters.append(self.primary)
        if self.fallback is not None:
            adapters.append(self.fallback)
        if not adapters:
            raise LLMUnavailableError(
                "no LLM provider is configured; set GEMINI_API_KEY (and optionally "
                "OPENAI_API_KEY for fallback)"
            )

        started = time.perf_counter()
        total_prompt = 0
        total_completion = 0
        total_cost = 0.0
        retry_count = 0
        last_error: LLMError | None = None

        for index, adapter in enumerate(adapters):
            is_fallback = adapter is self.fallback and self.primary is not None
            current_user_prompt = user_prompt
            failed_over = False
            for parse_attempt in range(2):
                try:
                    response = await adapter.generate(
                        system_prompt=system_prompt,
                        user_prompt=current_user_prompt,
                        schema=schema,
                    )
                except LLMProviderError as exc:
                    last_error = exc
                    if exc.kind in FALLBACK_KINDS and index == 0 and self.fallback is not None:
                        _emit(
                            on_event,
                            {
                                "type": "llm_fallback",
                                "purpose": purpose,
                                "from_model": adapter.model,
                                "to_model": self.fallback.model,
                                "reason": exc.kind,
                                "error": str(exc),
                            },
                        )
                        failed_over = True
                        break
                    raise

                total_prompt += response.prompt_tokens
                total_completion += response.completion_tokens
                total_cost += estimate_cost_usd(
                    adapter.model,
                    response.prompt_tokens,
                    response.completion_tokens,
                    at=self.pricing_at,
                )

                try:
                    parsed = parse_structured_response(response.text, schema)
                except (ValidationError, ValueError, json.JSONDecodeError) as exc:
                    error_text = _short_error(exc)
                    if parse_attempt == 0:
                        retry_count += 1
                        _emit(
                            on_event,
                            {
                                "type": "llm_retry",
                                "purpose": purpose,
                                "model": adapter.model,
                                "retry": retry_count,
                                "error": error_text,
                            },
                        )
                        current_user_prompt = build_repair_prompt(
                            original_user_prompt=user_prompt,
                            bad_output=response.text,
                            error=error_text,
                        )
                        continue

                    schema_error = LLMSchemaError(
                        f"{adapter.provider}:{adapter.model} returned invalid JSON for "
                        f"{schema.__name__} after one repair retry: {error_text}",
                        provider=adapter.provider,
                        model=adapter.model,
                        retries=1,
                        last_error=error_text,
                    )
                    last_error = schema_error
                    if index == 0 and self.fallback is not None:
                        _emit(
                            on_event,
                            {
                                "type": "llm_fallback",
                                "purpose": purpose,
                                "from_model": adapter.model,
                                "to_model": self.fallback.model,
                                "reason": "schema_failure",
                                "error": error_text,
                            },
                        )
                        failed_over = True
                        break
                    raise schema_error from exc

                return LLMResult(
                    output=parsed,
                    model_used=adapter.model,
                    provider=adapter.provider,
                    prompt_tokens=total_prompt,
                    completion_tokens=total_completion,
                    estimated_cost_usd=round(total_cost, 6),
                    ttft_ms=response.ttft_ms,
                    total_latency_ms=max(0, int(round((time.perf_counter() - started) * 1000))),
                    retry_count=retry_count,
                    fallback_used=is_fallback,
                )
            if failed_over:
                continue

        raise last_error or LLMUnavailableError("LLM call failed without a recorded error")


def build_llm_client(settings: Settings) -> LLMClient:
    """Create the Gemini-primary, OpenAI-fallback client from settings."""

    kwargs = {
        "timeout_seconds": settings.llm_timeout_seconds,
        "max_output_tokens": settings.llm_max_output_tokens,
        "temperature": settings.llm_temperature,
    }
    primary: LLMAdapter | None = None
    fallback: LLMAdapter | None = None
    if settings.gemini_api_key:
        primary = GeminiAdapter(
            model=settings.llm_primary_model,
            api_key=settings.gemini_api_key,
            **kwargs,
        )
    if settings.openai_api_key:
        fallback = OpenAIAdapter(
            model=settings.llm_fallback_model,
            api_key=settings.openai_api_key,
            **kwargs,
        )
    return LLMClient(primary, fallback)
