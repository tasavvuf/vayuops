"""Lazy singleton wrapper around sentence-transformers/all-MiniLM-L6-v2.

Importing this module is cheap: sentence-transformers (and torch behind it) is
imported only when the first dense encoding request arrives. Lexical-only search
and every non-RAG endpoint never load the model.

Weights live in a local cache directory outside git (default:
``apps/ai-service/data/huggingface``), which ``.gitignore`` already excludes.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from collections.abc import Sequence
from functools import lru_cache
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from app.config import Settings

logger = logging.getLogger(__name__)

DEFAULT_EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
EMBEDDING_DIM = 384


class EmbeddingModelError(RuntimeError):
    """Raised when the embedding model cannot be loaded or returns bad output."""


class Embedder(Protocol):
    model_name: str
    dimension: int

    def encode(
        self, texts: Sequence[str], *, batch_size: int | None = None
    ) -> list[list[float]]: ...


class MiniLMEmbedder:
    """CPU sentence-transformer loaded on first use, then reused."""

    def __init__(
        self,
        model_name: str = DEFAULT_EMBEDDING_MODEL,
        *,
        cache_dir: Path | str,
        device: str = "cpu",
        batch_size: int = 32,
    ) -> None:
        if batch_size < 1:
            raise ValueError("batch_size must be at least 1")
        self.model_name = model_name
        self.cache_dir = Path(cache_dir)
        self.device = device
        self.batch_size = batch_size
        self.dimension = EMBEDDING_DIM
        self._model: Any | None = None
        self._load_lock = threading.Lock()

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def _load(self) -> Any:
        if self._model is not None:
            return self._model
        with self._load_lock:
            if self._model is not None:
                return self._model
            logger.info(
                "loading embedding model %s on %s (cache: %s); first run downloads about 90 MB",
                self.model_name,
                self.device,
                self.cache_dir,
            )
            started = time.perf_counter()
            try:
                # Keep first-load progress bars out of service logs.
                os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
                from sentence_transformers import SentenceTransformer

                model = SentenceTransformer(
                    self.model_name,
                    device=self.device,
                    cache_folder=str(self.cache_dir),
                )
                dimension_getter = getattr(model, "get_embedding_dimension", None)
                if callable(dimension_getter):
                    dimension = int(dimension_getter() or 0)
                else:
                    dimension = int(model.get_sentence_embedding_dimension() or 0)
            except Exception as exc:
                logger.exception("failed to load embedding model %s", self.model_name)
                raise EmbeddingModelError(
                    f"could not load embedding model {self.model_name}: {exc}"
                ) from exc
            if dimension <= 0:
                raise EmbeddingModelError(
                    f"embedding model {self.model_name} reported an invalid dimension"
                )
            self.dimension = dimension
            self._model = model
            logger.info(
                "embedding model %s loaded in %.1fs (dim=%d, device=%s, batch_size=%d)",
                self.model_name,
                time.perf_counter() - started,
                self.dimension,
                self.device,
                self.batch_size,
            )
            return model

    def encode(self, texts: Sequence[str], *, batch_size: int | None = None) -> list[list[float]]:
        if not texts:
            return []
        cleaned = list(texts)
        for index, text in enumerate(cleaned):
            if not isinstance(text, str) or not text.strip():
                raise ValueError(f"text at index {index} is empty; cannot embed it")
        model = self._load()
        effective_batch = self.batch_size if batch_size is None else int(batch_size)
        if effective_batch < 1:
            raise ValueError("batch_size must be at least 1")
        try:
            vectors = model.encode(
                cleaned,
                batch_size=effective_batch,
                show_progress_bar=False,
                convert_to_numpy=True,
                normalize_embeddings=True,
            )
        except Exception as exc:
            raise EmbeddingModelError(f"embedding failed: {exc}") from exc
        array = np.asarray(vectors, dtype=np.float32)
        if array.ndim != 2 or array.shape[0] != len(cleaned):
            raise EmbeddingModelError(
                f"embedding model returned shape {array.shape} for {len(cleaned)} inputs"
            )
        if array.shape[1] != self.dimension:
            raise EmbeddingModelError(
                f"embedding dimension {array.shape[1]} does not match {self.dimension}"
            )
        if not np.isfinite(array).all():
            raise EmbeddingModelError("embedding model returned non-finite values")
        return array.astype(float).tolist()


@lru_cache(maxsize=4)
def _cached_embedder(
    model_name: str,
    cache_dir: str,
    device: str,
    batch_size: int,
) -> MiniLMEmbedder:
    return MiniLMEmbedder(
        model_name,
        cache_dir=cache_dir,
        device=device,
        batch_size=batch_size,
    )


def get_embedder(settings: Settings) -> MiniLMEmbedder:
    """Return the process-wide lazy embedder for these settings."""

    return _cached_embedder(
        settings.rag_embedding_model,
        str(settings.resolved_embedding_cache_dir()),
        settings.rag_embedding_device,
        settings.rag_embedding_batch_size,
    )


def reset_embedder_cache() -> None:
    """Drop cached wrappers (used by tests and future model switches)."""

    _cached_embedder.cache_clear()
