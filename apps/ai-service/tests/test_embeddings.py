import logging
import math
import sys
import types
from pathlib import Path

import numpy as np
import pytest
from google import genai

from app.config import SERVICE_ROOT, Settings
from app.rag.embeddings import (
    EMBEDDING_DIM,
    EmbeddingModelError,
    GeminiEmbedder,
    MiniLMEmbedder,
    get_embedder,
    reset_embedder_cache,
)


def _settings(tmp_path: Path, **overrides) -> Settings:
    values = {
        "_env_file": None,
        "database_url": None,
        "local_db_path": tmp_path / "embeddings.db",
        "rag_embedding_cache_dir": tmp_path / "hf-cache",
        "rag_embedding_batch_size": 16,
    }
    values.update(overrides)
    return Settings(**values)


class _FakeEmbedding:
    def __init__(self, values: list[float]) -> None:
        self.values = values


class _FakeResponse:
    def __init__(self, embeddings: list[_FakeEmbedding]) -> None:
        self.embeddings = embeddings


def _install_fake_gemini(monkeypatch, behavior):
    calls: list[dict] = []
    api_keys: list[str | None] = []

    class FakeModels:
        def embed_content(self, *, model, contents, config):
            calls.append(
                {
                    "model": model,
                    "contents": list(contents),
                    "task_type": config.task_type,
                    "output_dimensionality": config.output_dimensionality,
                }
            )
            return behavior(contents, config, len(calls))

    class FakeClient:
        def __init__(self, *, api_key):
            api_keys.append(api_key)
            self.models = FakeModels()

    monkeypatch.setattr(genai, "Client", FakeClient)
    return calls, api_keys


def _one_hot_behavior(contents, _config, _call_number):
    rows = []
    for index, text in enumerate(contents):
        vector = np.zeros(EMBEDDING_DIM, dtype=np.float32)
        vector[(index + len(text)) % EMBEDDING_DIM] = 3.0
        vector[(index + 1) % EMBEDDING_DIM] = 4.0
        rows.append(_FakeEmbedding(vector.tolist()))
    return _FakeResponse(rows)


def test_settings_cache_dir_defaults_under_gitignored_data(tmp_path: Path) -> None:
    default = Settings(_env_file=None, database_url=None, rag_embedding_cache_dir="")
    assert default.rag_embedding_cache_dir is None
    assert default.resolved_embedding_cache_dir() == SERVICE_ROOT / "data" / "huggingface"

    configured = _settings(tmp_path)
    assert configured.resolved_embedding_cache_dir() == tmp_path / "hf-cache"


def test_get_embedder_is_a_lazy_gemini_singleton(tmp_path: Path) -> None:
    reset_embedder_cache()
    try:
        settings = _settings(tmp_path, gemini_api_key="test-key")
        first = get_embedder(settings)
        second = get_embedder(settings)
        assert first is second
        assert isinstance(first, GeminiEmbedder)
        assert first.loaded is False
        assert first.model_name == "gemini-embedding-001"
        assert first.dimension == EMBEDDING_DIM == 384
        # Encoding an empty batch must not create the API client either.
        assert first.encode([]) == []
        assert first.loaded is False
    finally:
        reset_embedder_cache()


def test_get_embedder_can_select_legacy_minilm(tmp_path: Path) -> None:
    reset_embedder_cache()
    try:
        settings = _settings(
            tmp_path,
            rag_embedding_provider="minilm",
            rag_embedding_model="sentence-transformers/all-MiniLM-L6-v2",
        )
        embedder = get_embedder(settings)
        assert isinstance(embedder, MiniLMEmbedder)
        assert embedder.loaded is False
        assert embedder.cache_dir == tmp_path / "hf-cache"
    finally:
        reset_embedder_cache()


def test_gemini_embedder_normalizes_vectors_batches_and_task_types(
    monkeypatch, tmp_path: Path
) -> None:
    calls, api_keys = _install_fake_gemini(monkeypatch, _one_hot_behavior)
    embedder = GeminiEmbedder(
        "gemini-embedding-001",
        api_key="secret-test-key",
        batch_size=2,
        cache_size=0,
    )
    assert embedder.loaded is False

    documents = embedder.encode(["first chunk", "second chunk", "third chunk"])
    assert embedder.loaded is True
    assert api_keys == ["secret-test-key"]
    assert [call["contents"] for call in calls] == [
        ["first chunk", "second chunk"],
        ["third chunk"],
    ]
    assert all(call["model"] == "gemini-embedding-001" for call in calls)
    assert all(call["task_type"] == "RETRIEVAL_DOCUMENT" for call in calls)
    assert all(call["output_dimensionality"] == 384 for call in calls)

    assert len(documents) == 3
    for vector in documents:
        assert len(vector) == EMBEDDING_DIM
        assert all(isinstance(value, float) for value in vector)
        assert math.isclose(math.sqrt(sum(value * value for value in vector)), 1.0, rel_tol=1e-9)

    query = embedder.encode(["same wording"], task_type="RETRIEVAL_QUERY")
    assert len(query) == 1
    assert len(query[0]) == EMBEDDING_DIM
    assert calls[-1]["contents"] == ["same wording"]
    assert calls[-1]["task_type"] == "RETRIEVAL_QUERY"

    # Same text, different task type is a separate cache entry.
    embedder.encode(["same wording"], task_type="RETRIEVAL_DOCUMENT")
    assert len(calls) == 4


def test_gemini_embedder_caches_by_task_type_and_text(monkeypatch) -> None:
    calls, _api_keys = _install_fake_gemini(monkeypatch, _one_hot_behavior)
    embedder = GeminiEmbedder("gemini-embedding-001", api_key="test", batch_size=2)

    first = embedder.encode(["cached chunk"])
    second = embedder.encode(["cached chunk", "new chunk"])
    assert len(calls) == 2
    assert calls[1]["contents"] == ["new chunk"]
    assert second[0] == first[0]
    # A different task type must not reuse the document vector.
    embedder.encode(["cached chunk"], task_type="RETRIEVAL_QUERY")
    assert len(calls) == 3


def test_gemini_embedder_requires_api_key(monkeypatch) -> None:
    calls, api_keys = _install_fake_gemini(monkeypatch, _one_hot_behavior)
    embedder = GeminiEmbedder("gemini-embedding-001", api_key=None)
    with pytest.raises(EmbeddingModelError, match="GEMINI_API_KEY"):
        embedder.encode(["hello"])
    assert embedder.loaded is False
    assert calls == []
    assert api_keys == []


def test_gemini_embedder_retries_transient_errors_and_backs_off(monkeypatch) -> None:
    class TransientError(Exception):
        def __init__(self, code: int) -> None:
            super().__init__(f"upstream returned {code}")
            self.code = code

    def flaky(contents, _config, call_number):
        if call_number < 3:
            raise TransientError(429 if call_number == 1 else 503)
        return _one_hot_behavior(contents, _config, call_number)

    calls, _api_keys = _install_fake_gemini(monkeypatch, flaky)
    sleeps: list[float] = []
    embedder = GeminiEmbedder(
        "gemini-embedding-001",
        api_key="test",
        max_retries=2,
        backoff_base_seconds=0.25,
        cache_size=0,
        sleep=sleeps.append,
    )
    vectors = embedder.encode(["retry me"])
    assert len(calls) == 3
    assert sleeps == [0.25, 0.5]
    assert math.isclose(sum(value * value for value in vectors[0]), 1.0, rel_tol=1e-9)

    raises_calls, _ = _install_fake_gemini(
        monkeypatch,
        lambda *_: (_ for _ in ()).throw(TransientError(503)),
    )
    failing = GeminiEmbedder(
        "gemini-2",
        api_key="test",
        max_retries=1,
        backoff_base_seconds=0.1,
        cache_size=0,
        sleep=sleeps.append,
    )
    with pytest.raises(EmbeddingModelError, match="status 503"):
        failing.encode(["still failing"])
    assert len(raises_calls) == 2
    assert sleeps[-1] == 0.1

    non_retryable_calls, _ = _install_fake_gemini(
        monkeypatch,
        lambda *_: (_ for _ in ()).throw(TransientError(400)),
    )
    before = len(sleeps)
    non_retryable = GeminiEmbedder(
        "gemini-2",
        api_key="test",
        max_retries=1,
        backoff_base_seconds=0.1,
        cache_size=0,
        sleep=sleeps.append,
    )
    with pytest.raises(EmbeddingModelError, match="status 400"):
        non_retryable.encode(["bad request"])
    assert len(non_retryable_calls) == 1
    assert len(sleeps) == before


@pytest.mark.parametrize(
    ("response_factory", "message"),
    [
        (lambda: _FakeResponse([]), "returned 0 embeddings"),
        (
            lambda: _FakeResponse([_FakeEmbedding([1.0] * (EMBEDDING_DIM - 1))]),
            "does not match 384",
        ),
        (
            lambda: _FakeResponse([_FakeEmbedding([float("nan")] * EMBEDDING_DIM)]),
            "non-finite",
        ),
        (
            lambda: _FakeResponse([_FakeEmbedding([0.0] * EMBEDDING_DIM)]),
            "zero-norm",
        ),
    ],
)
def test_gemini_embedder_rejects_bad_outputs(monkeypatch, response_factory, message) -> None:
    calls, _ = _install_fake_gemini(monkeypatch, lambda *_args: response_factory())
    embedder = GeminiEmbedder("gemini-embedding-001", api_key="test", max_retries=0)
    with pytest.raises(EmbeddingModelError, match=message):
        embedder.encode(["hello"])
    assert len(calls) == 1


def test_gemini_embedder_rejects_empty_input_before_calling_api(monkeypatch) -> None:
    calls, _ = _install_fake_gemini(monkeypatch, _one_hot_behavior)
    embedder = GeminiEmbedder("gemini-embedding-001", api_key="test", cache_size=0)
    with pytest.raises(ValueError, match="empty"):
        embedder.encode(["ok", "   "])
    assert calls == []
    assert embedder.loaded is False


def test_minilm_embedder_loads_once_and_batches(monkeypatch, tmp_path: Path, caplog) -> None:
    created: list[object] = []

    class FakeSentenceTransformer:
        def __init__(self, model_name: str, *, device: str, cache_folder: str) -> None:
            self.model_name = model_name
            self.device = device
            self.cache_folder = cache_folder
            self.calls: list[dict] = []
            created.append(self)

        def get_sentence_embedding_dimension(self) -> int:
            return EMBEDDING_DIM

        def encode(self, texts: list[str], **kwargs):
            self.calls.append({"texts": list(texts), **kwargs})
            rows = []
            for index, text in enumerate(texts):
                vector = np.zeros(EMBEDDING_DIM, dtype=np.float32)
                vector[index % EMBEDDING_DIM] = 1.0
                vector[(index + len(text)) % EMBEDDING_DIM] = 0.5
                rows.append(vector)
            return np.asarray(rows)

    fake_module = types.ModuleType("sentence_transformers")
    fake_module.SentenceTransformer = FakeSentenceTransformer
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_module)

    with caplog.at_level(logging.INFO):
        embedder = MiniLMEmbedder("fake/minilm", cache_dir=tmp_path / "cache", batch_size=8)
        assert embedder.loaded is False
        first = embedder.encode(["first chunk", "second chunk"], task_type="RETRIEVAL_QUERY")
        second = embedder.encode(["third chunk"])

    assert embedder.loaded is True
    assert len(created) == 1
    instance = created[0]
    assert instance.model_name == "fake/minilm"
    assert instance.device == "cpu"
    assert instance.cache_folder == str(tmp_path / "cache")
    assert len(first) == 2 and len(second) == 1
    assert len(first[0]) == EMBEDDING_DIM
    assert all(isinstance(value, float) for value in first[0])
    calls = instance.calls
    assert calls[0]["batch_size"] == 8
    assert calls[0]["normalize_embeddings"] is True
    assert calls[0]["show_progress_bar"] is False
    assert calls[0]["convert_to_numpy"] is True
    assert calls[1]["texts"] == ["third chunk"]
    messages = "\n".join(record.getMessage() for record in caplog.records)
    assert "loading legacy embedding model fake/minilm on cpu" in messages
    assert "embedding model fake/minilm loaded" in messages


def test_minilm_embedder_rejects_bad_input_and_bad_outputs(monkeypatch, tmp_path: Path) -> None:
    class BadOutput:
        def get_sentence_embedding_dimension(self) -> int:
            return 3

        def encode(self, texts, **kwargs):
            return np.ones((len(texts), 2), dtype=np.float32)

    fake_module = types.ModuleType("sentence_transformers")
    fake_module.SentenceTransformer = lambda *args, **kwargs: BadOutput()
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_module)

    embedder = MiniLMEmbedder("fake/bad", cache_dir=tmp_path)
    with pytest.raises(ValueError, match="empty"):
        embedder.encode(["ok", "   "])
    assert embedder.loaded is False
    with pytest.raises(EmbeddingModelError, match="does not match"):
        embedder.encode(["ok"])


def test_minilm_embedder_wraps_load_failures(monkeypatch, tmp_path: Path) -> None:
    def explode(*args, **kwargs):
        raise OSError("model download failed")

    fake_module = types.ModuleType("sentence_transformers")
    fake_module.SentenceTransformer = explode
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_module)

    embedder = MiniLMEmbedder("fake/missing", cache_dir=tmp_path)
    with pytest.raises(EmbeddingModelError, match="model download failed"):
        embedder.encode(["anything"])
    assert not embedder.loaded
