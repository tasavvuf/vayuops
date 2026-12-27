import logging
import sys
import types
from pathlib import Path

import numpy as np
import pytest

from app.config import SERVICE_ROOT, Settings
from app.rag.embeddings import (
    EMBEDDING_DIM,
    EmbeddingModelError,
    MiniLMEmbedder,
    get_embedder,
    reset_embedder_cache,
)


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=None,
        local_db_path=tmp_path / "embeddings.db",
        rag_embedding_cache_dir=tmp_path / "hf-cache",
        rag_embedding_batch_size=16,
    )


def test_settings_cache_dir_defaults_under_gitignored_data(tmp_path: Path) -> None:
    default = Settings(_env_file=None, database_url=None, rag_embedding_cache_dir="")
    assert default.rag_embedding_cache_dir is None
    assert default.resolved_embedding_cache_dir() == SERVICE_ROOT / "data" / "huggingface"

    configured = _settings(tmp_path)
    assert configured.resolved_embedding_cache_dir() == tmp_path / "hf-cache"


def test_get_embedder_is_a_lazy_singleton(tmp_path: Path) -> None:
    reset_embedder_cache()
    try:
        settings = _settings(tmp_path)
        first = get_embedder(settings)
        second = get_embedder(settings)
        assert first is second
        assert first.loaded is False
        assert first.model_name == "sentence-transformers/all-MiniLM-L6-v2"
        assert first.dimension == EMBEDDING_DIM == 384
        assert first.cache_dir == tmp_path / "hf-cache"
        # Encoding an empty batch must not trigger the heavy import either.
        assert first.encode([]) == []
        assert first.loaded is False
    finally:
        reset_embedder_cache()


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
        first = embedder.encode(["first chunk", "second chunk"])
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
    assert "loading embedding model fake/minilm on cpu" in messages
    assert "embedding model fake/minilm loaded" in messages


def test_embedder_rejects_bad_input_and_bad_outputs(monkeypatch, tmp_path: Path) -> None:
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


def test_embedder_wraps_load_failures(monkeypatch, tmp_path: Path) -> None:
    def explode(*args, **kwargs):
        raise OSError("model download failed")

    fake_module = types.ModuleType("sentence_transformers")
    fake_module.SentenceTransformer = explode
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_module)

    embedder = MiniLMEmbedder("fake/missing", cache_dir=tmp_path)
    with pytest.raises(EmbeddingModelError, match="model download failed"):
        embedder.encode(["anything"])
    assert not embedder.loaded
