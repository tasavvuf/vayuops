from __future__ import annotations

import asyncio
from datetime import date
from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import BaseModel, ValidationError

from app.llm.client import (
    GeminiAdapter,
    LLMClient,
    LLMProviderError,
    LLMSchemaError,
    LLMUnavailableError,
    OpenAIAdapter,
    ProviderResponse,
    parse_structured_response,
)
from app.llm.pricing import estimate_cost_usd

PRICING_DAY = date(2026, 12, 29)
PRIMARY_MODEL = "gemini-3.8-flash"
FALLBACK_MODEL = "gpt-5.4-mini"


class Plan(BaseModel):
    summary: str
    confidence: float


def _response(
    text: str,
    *,
    prompt_tokens: int = 100,
    completion_tokens: int = 50,
    ttft_ms: int = 25,
) -> ProviderResponse:
    return ProviderResponse(
        text=text,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        ttft_ms=ttft_ms,
    )


class FakeAdapter:
    def __init__(self, provider: str, model: str, responses: list[Any]) -> None:
        self.provider = provider
        self.model = model
        self.responses = list(responses)
        self.calls: list[dict[str, Any]] = []

    async def generate(self, *, system_prompt: str, user_prompt: str, schema: type[BaseModel]):
        self.calls.append(
            {
                "system_prompt": system_prompt,
                "user_prompt": user_prompt,
                "schema": schema.__name__,
            }
        )
        item = self.responses.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


async def test_structured_call_tracks_tokens_cost_and_latency() -> None:
    adapter = FakeAdapter(
        "gemini", PRIMARY_MODEL, [_response('{"summary":"hold","confidence":0.8}')]
    )
    client = LLMClient(adapter, pricing_at=PRICING_DAY)
    events: list[dict[str, Any]] = []

    result = await client.generate_structured(
        schema=Plan,
        system_prompt="sys",
        user_prompt="user",
        purpose="draft_action_plan",
        on_event=events.append,
    )

    assert result.output == Plan(summary="hold", confidence=0.8)
    assert result.model_used == PRIMARY_MODEL
    assert result.provider == "gemini"
    assert result.prompt_tokens == 100
    assert result.completion_tokens == 50
    assert result.estimated_cost_usd == estimate_cost_usd(PRIMARY_MODEL, 100, 50, at=PRICING_DAY)
    assert result.ttft_ms == 25
    assert result.total_latency_ms >= 0
    assert result.retry_count == 0
    assert result.fallback_used is False
    assert events == []
    meta = result.meta()
    assert meta["model_used"] == PRIMARY_MODEL
    assert meta["estimated_cost_usd"] == result.estimated_cost_usd
    assert adapter.calls == [
        {"system_prompt": "sys", "user_prompt": "user", "schema": "Plan"},
    ]


async def test_schema_failure_gets_one_repair_retry() -> None:
    adapter = FakeAdapter(
        "gemini",
        PRIMARY_MODEL,
        [
            _response("not json at all"),
            _response(
                '{"summary":"repaired","confidence":0.5}',
                prompt_tokens=120,
                completion_tokens=40,
            ),
        ],
    )
    client = LLMClient(adapter, pricing_at=PRICING_DAY)
    events: list[dict[str, Any]] = []

    result = await client.generate_structured(
        schema=Plan,
        system_prompt="sys",
        user_prompt="original prompt",
        purpose="draft_action_plan",
        on_event=events.append,
    )

    assert result.output.summary == "repaired"
    assert result.retry_count == 1
    assert result.prompt_tokens == 220
    assert result.completion_tokens == 90
    expected_cost = estimate_cost_usd(PRIMARY_MODEL, 100, 50, at=PRICING_DAY) + estimate_cost_usd(
        PRIMARY_MODEL, 120, 40, at=PRICING_DAY
    )
    assert result.estimated_cost_usd == pytest.approx(expected_cost, abs=1e-6)
    assert len(adapter.calls) == 2
    repair_prompt = adapter.calls[1]["user_prompt"]
    assert "original prompt" in repair_prompt
    assert "not json at all" in repair_prompt
    assert "could not be parsed" in repair_prompt
    assert len(events) == 1
    assert events[0]["type"] == "llm_retry"
    assert events[0]["purpose"] == "draft_action_plan"
    assert events[0]["model"] == PRIMARY_MODEL
    assert events[0]["retry"] == 1


async def test_schema_failure_twice_raises_loudly_without_fallback() -> None:
    adapter = FakeAdapter(
        "gemini",
        PRIMARY_MODEL,
        [_response('{"summary":"missing confidence"}'), _response("still bad")],
    )
    client = LLMClient(adapter, pricing_at=PRICING_DAY)
    events: list[dict[str, Any]] = []

    with pytest.raises(LLMSchemaError, match="after one repair retry"):
        await client.generate_structured(
            schema=Plan,
            system_prompt="sys",
            user_prompt="user",
            on_event=events.append,
        )

    assert len(adapter.calls) == 2
    assert [event["type"] for event in events] == ["llm_retry"]


@pytest.mark.parametrize("kind", ["timeout", "rate_limit"])
async def test_timeout_and_429_trigger_fallback(kind: str) -> None:
    primary = FakeAdapter(
        "gemini",
        PRIMARY_MODEL,
        [
            LLMProviderError(
                "primary failed",
                provider="gemini",
                model=PRIMARY_MODEL,
                kind=kind,  # type: ignore[arg-type]
            )
        ],
    )
    fallback = FakeAdapter(
        "openai",
        FALLBACK_MODEL,
        [
            _response(
                '{"summary":"fallback","confidence":0.6}',
                prompt_tokens=80,
                completion_tokens=20,
            )
        ],
    )
    client = LLMClient(primary, fallback, pricing_at=PRICING_DAY)
    events: list[dict[str, Any]] = []

    result = await client.generate_structured(
        schema=Plan,
        system_prompt="sys",
        user_prompt="user",
        on_event=events.append,
    )

    assert result.output.summary == "fallback"
    assert result.model_used == FALLBACK_MODEL
    assert result.provider == "openai"
    assert result.fallback_used is True
    assert result.retry_count == 0
    assert result.estimated_cost_usd == estimate_cost_usd(FALLBACK_MODEL, 80, 20, at=PRICING_DAY)
    assert len(primary.calls) == 1 and len(fallback.calls) == 1
    assert events[0]["type"] == "llm_fallback"
    assert events[0]["reason"] == kind
    assert events[0]["to_model"] == FALLBACK_MODEL


async def test_repeated_schema_failure_falls_back_to_openai() -> None:
    primary = FakeAdapter(
        "gemini",
        PRIMARY_MODEL,
        [_response("bad one"), _response("bad two")],
    )
    fallback = FakeAdapter(
        "openai",
        FALLBACK_MODEL,
        [_response('{"summary":"from fallback","confidence":0.4}')],
    )
    client = LLMClient(primary, fallback, pricing_at=PRICING_DAY)
    events: list[dict[str, Any]] = []

    result = await client.generate_structured(
        schema=Plan, system_prompt="sys", user_prompt="user", on_event=events.append
    )

    assert result.output.summary == "from fallback"
    assert result.fallback_used is True
    assert result.retry_count == 1
    assert len(primary.calls) == 2
    assert len(fallback.calls) == 1
    assert [event["type"] for event in events] == ["llm_retry", "llm_fallback"]
    assert events[1]["reason"] == "schema_failure"
    # Tokens from both failed primary attempts count toward spend.
    assert result.prompt_tokens == 300
    assert result.completion_tokens == 150
    expected_cost = 2 * estimate_cost_usd(
        PRIMARY_MODEL, 100, 50, at=PRICING_DAY
    ) + estimate_cost_usd(FALLBACK_MODEL, 100, 50, at=PRICING_DAY)
    assert result.estimated_cost_usd == pytest.approx(expected_cost, abs=1e-6)


async def test_auth_error_does_not_fall_back() -> None:
    primary = FakeAdapter(
        "gemini",
        PRIMARY_MODEL,
        [
            LLMProviderError(
                "bad key", provider="gemini", model=PRIMARY_MODEL, kind="auth", status_code=401
            )
        ],
    )
    fallback = FakeAdapter("openai", FALLBACK_MODEL, [_response('{"summary":"x","confidence":1}')])
    client = LLMClient(primary, fallback, pricing_at=PRICING_DAY)

    with pytest.raises(LLMProviderError, match="bad key"):
        await client.generate_structured(
            schema=Plan, system_prompt="sys", user_prompt="user"
        )

    assert fallback.calls == []


async def test_no_provider_configured_raises_unavailable() -> None:
    client = LLMClient(None, None)
    assert client.configured is False
    with pytest.raises(LLMUnavailableError, match="GEMINI_API_KEY"):
        await client.generate_structured(schema=Plan, system_prompt="sys", user_prompt="user")


async def test_openai_only_client_uses_fallback_model_without_fallback_flag() -> None:
    openai_adapter = FakeAdapter(
        "openai", FALLBACK_MODEL, [_response('{"summary":"only","confidence":0.7}')]
    )
    client = LLMClient(None, openai_adapter, pricing_at=PRICING_DAY)
    result = await client.generate_structured(
        schema=Plan, system_prompt="sys", user_prompt="user"
    )
    assert result.model_used == FALLBACK_MODEL
    assert result.fallback_used is False


def test_parse_structured_response_strips_fences_only() -> None:
    parsed = parse_structured_response(
        '```json\n{"summary":"fenced","confidence":0.2}\n```', Plan
    )
    assert parsed.summary == "fenced"
    with pytest.raises(ValidationError):
        parse_structured_response('```json\n{"summary":"no confidence"}\n```', Plan)
    with pytest.raises(ValueError, match="empty"):
        parse_structured_response("   ", Plan)


class _GeminiStream:
    def __init__(self, chunks: list[Any]) -> None:
        self._chunks = chunks
        self._iterator: Any = None

    def __aiter__(self) -> _GeminiStream:
        self._iterator = iter(self._chunks)
        return self

    async def __anext__(self) -> Any:
        try:
            return next(self._iterator)
        except StopIteration as exc:
            raise StopAsyncIteration from exc


class _FakeGeminiModels:
    def __init__(self, chunks: list[Any] | None = None, *, error: Exception | None = None):
        self.chunks = chunks or []
        self.error = error
        self.calls: list[dict[str, Any]] = []

    def generate_content_stream(self, *, model: str, contents: str, config: Any):
        self.calls.append({"model": model, "contents": contents, "config": config})
        if self.error is not None:
            raise self.error
        return _GeminiStream(self.chunks)


class _FakeGeminiClient:
    def __init__(self, models: _FakeGeminiModels) -> None:
        self.aio = SimpleNamespace(models=models)


async def test_gemini_adapter_streams_text_and_usage() -> None:
    models = _FakeGeminiModels(
        [
            SimpleNamespace(text='{"summary":"ok",', usage_metadata=None),
            SimpleNamespace(
                text='"confidence":0.9}',
                usage_metadata=SimpleNamespace(prompt_token_count=12, candidates_token_count=8),
            ),
        ]
    )
    adapter = GeminiAdapter(
        model=PRIMARY_MODEL, api_key="test-key", client=_FakeGeminiClient(models)
    )

    response = await adapter.generate(system_prompt="sys", user_prompt="hello", schema=Plan)

    assert response.text == '{"summary":"ok","confidence":0.9}'
    assert response.prompt_tokens == 12
    assert response.completion_tokens == 8
    assert response.ttft_ms >= 0
    call = models.calls[0]
    assert call["model"] == PRIMARY_MODEL
    assert call["contents"] == "hello"
    assert call["config"].response_mime_type == "application/json"
    assert call["config"].response_schema is Plan


async def test_gemini_adapter_maps_rate_limit_timeout_and_missing_usage() -> None:
    class RateLimitError(Exception):
        pass

    rate_limited = GeminiAdapter(
        model=PRIMARY_MODEL,
        api_key="test",
        client=_FakeGeminiClient(_FakeGeminiModels(error=RateLimitError("429"))),
    )
    with pytest.raises(LLMProviderError) as excinfo:
        await rate_limited.generate(system_prompt="sys", user_prompt="hi", schema=Plan)
    assert excinfo.value.kind == "rate_limit"

    async def slow_stream():
        yield SimpleNamespace(text='{"summary":"x",', usage_metadata=None)
        await asyncio.sleep(0.2)
        yield SimpleNamespace(
            text='"confidence":0.1}',
            usage_metadata=SimpleNamespace(prompt_token_count=1, candidates_token_count=1),
        )

    class SlowModels:
        def generate_content_stream(self, **_kwargs):
            return slow_stream()

    slow = GeminiAdapter(
        model=PRIMARY_MODEL,
        api_key="test",
        timeout_seconds=0.01,
        client=SimpleNamespace(aio=SimpleNamespace(models=SlowModels())),
    )
    with pytest.raises(LLMProviderError) as timeout_info:
        await slow.generate(system_prompt="sys", user_prompt="hi", schema=Plan)
    assert timeout_info.value.kind == "timeout"

    no_usage = GeminiAdapter(
        model=PRIMARY_MODEL,
        api_key="test",
        client=_FakeGeminiClient(
            _FakeGeminiModels([SimpleNamespace(text='{"summary":"x","confidence":0.5}')])
        ),
    )
    with pytest.raises(LLMProviderError) as usage_info:
        await no_usage.generate(system_prompt="sys", user_prompt="hi", schema=Plan)
    assert usage_info.value.kind == "missing_usage"


class _FakeOpenAICompletions:
    def __init__(self, chunks: list[Any] | None = None, *, error: Exception | None = None):
        self.chunks = chunks or []
        self.error = error
        self.calls: list[dict[str, Any]] = []

    async def create(self, **kwargs: Any):
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error

        async def generate():
            for chunk in self.chunks:
                yield chunk

        return generate()


class _FakeOpenAIClient:
    def __init__(self, completions: _FakeOpenAICompletions) -> None:
        self.chat = SimpleNamespace(completions=completions)


async def test_openai_adapter_streams_json_and_usage() -> None:
    completions = _FakeOpenAICompletions(
        [
            SimpleNamespace(
                choices=[SimpleNamespace(delta=SimpleNamespace(content='{"summary":"ok",'))],
                usage=None,
            ),
            SimpleNamespace(
                choices=[SimpleNamespace(delta=SimpleNamespace(content='"confidence":0.8}'))],
                usage=None,
            ),
            SimpleNamespace(
                choices=[],
                usage=SimpleNamespace(prompt_tokens=30, completion_tokens=10),
            ),
        ]
    )
    adapter = OpenAIAdapter(
        model=FALLBACK_MODEL,
        api_key="test",
        client=_FakeOpenAIClient(completions),
    )

    response = await adapter.generate(system_prompt="sys", user_prompt="hello", schema=Plan)

    assert response.text == '{"summary":"ok","confidence":0.8}'
    assert response.prompt_tokens == 30
    assert response.completion_tokens == 10
    call = completions.calls[0]
    assert call["model"] == FALLBACK_MODEL
    assert call["stream"] is True
    assert call["stream_options"] == {"include_usage": True}
    assert call["response_format"] == {"type": "json_object"}
    assert call["messages"][0] == {"role": "system", "content": "sys"}
    assert "hello" in call["messages"][1]["content"]


async def test_openai_adapter_maps_429_error() -> None:
    class RateLimitError(Exception):
        status_code = 429

    adapter = OpenAIAdapter(
        model=FALLBACK_MODEL,
        api_key="test",
        client=_FakeOpenAIClient(
            _FakeOpenAICompletions(error=RateLimitError("slow down"))
        ),
    )
    with pytest.raises(LLMProviderError) as excinfo:
        await adapter.generate(system_prompt="sys", user_prompt="hi", schema=Plan)
    assert excinfo.value.kind == "rate_limit"
    assert excinfo.value.status_code == 429
