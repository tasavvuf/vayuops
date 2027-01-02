"""Embedding backends for SOP ingestion and query retrieval.

The default backend calls Gemini's ``gemini-embedding-001`` through the hosted
API at 384 dimensions, which keeps the Render free instance small: no PyTorch
or sentence-transformers import, no model download, and no local weights in
memory. Vectors are L2-normalized by hand because Gemini returns truncated
embeddings with norms below 1.

The legacy local MiniLM backend stays available for offline development when
the optional ``train`` extra is installed. It is selected explicitly through
``RAG_EMBEDDING_PROVIDER=minilm``; the default path never imports it.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Sequence
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, Protocol

import numpy as np

from app.config import Settings

logger = logging.getLogger(__name__)

DEFAULT_EMBEDDING_MODEL = "gemini-embedding-001"
LEGACY_EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
EMBEDDING_DIM = 384
RETRIEVAL_DOCUMENT = "RETRIEVAL_DOCUMENT"
RETRIEVAL_QUERY = "RETRIEVAL_QUERY"
TaskType = Literal["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"]
RETRYABLE_STATUS_CODES = frozenset({429, 500, 502, 503, 504})


class EmbeddingModelError(RuntimeError):
    """Raised when the embedding backend cannot produce valid vectors."""


class Embedder(Protocol):
    model_name: str
    dimension: int

    def encode(
        self,
        texts: Sequence[str],
        *,
        batch_size: int | None = None,
        task_type: TaskType = RETRIEVAL_DOCUMENT,
    ) -> list[list[float]]: ...


def _validate_texts(texts: Sequence[str]) -> list[str]:
    cleaned = list(texts)
    for index, text in enumerate(cleaned):
        if not isinstance(text, str) or not text.strip():
            raise ValueError(f"text at index {index} is empty; cannot embed it")
    return cleaned


def _embedding_values(item: Any) -> Sequence[float]:
    if isinstance(item, dict):
        values = item.get("values")
        if values is None and "embedding" in item:
            return _embedding_values(item["embedding"])
        if values is None:
            raise EmbeddingModelError("embedding response item has no values")
        return values
    values = getattr(item, "values", None)
    if values is None:
        raise EmbeddingModelError("embedding response item has no values")
    return values


def _status_code(exc: BaseException) -> int | None:
    for attr in ("code", "status_code"):
        value = getattr(exc, attr, None)
        if isinstance(value, int):
            return value
    response = getattr(exc, "response", None)
    value = getattr(response, "status_code", None)
    if isinstance(value, int):
        return value
    return None


def _is_transient(exc: BaseException) -> bool:
    if _status_code(exc) in RETRYABLE_STATUS_CODES:
        return True
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True
    try:
        import httpx
    except ImportError:  # pragma: no cover - httpx is a runtime dependency
        return False
    return isinstance(exc, (httpx.TimeoutException, httpx.TransportError))


class GeminiEmbedder:
    """Hosted Gemini embeddings with batching, caching, retry, and unit norms."""

    def __init__(
        self,
        model_name: str = DEFAULT_EMBEDDING_MODEL,
        *,
        api_key: str | None,
        dimension: int = EMBEDDING_DIM,
        batch_size: int = 32,
        max_retries: int = 3,
        backoff_base_seconds: float = 0.5,
        cache_size: int = 256,
        sleep: Callable[[float], None] | None = None,
    ) -> None:
        cleaned_model = model_name.strip()
        if not cleaned_model:
            raise ValueError("embedding model name cannot be blank")
        if dimension < 1:
            raise ValueError("dimension must be at least 1")
        if batch_size < 1:
            raise ValueError("batch_size must be at least 1")
        if max_retries < 0:
            raise ValueError("max_retries cannot be negative")
        if backoff_base_seconds < 0:
            raise ValueError("backoff_base_seconds cannot be negative")
        if cache_size < 0:
            raise ValueError("cache_size cannot be negative")
        self.model_name = cleaned_model
        self.dimension = int(dimension)
        self.batch_size = int(batch_size)
        self.max_retries = int(max_retries)
        self.backoff_base_seconds = float(backoff_base_seconds)
        self.cache_size = int(cache_size)
        self._api_key = api_key.strip() if isinstance(api_key, str) and api_key.strip() else None
        self._sleep = sleep or time.sleep
        self._client: Any | None = None
        self._client_lock = threading.Lock()
        self._cache: OrderedDict[tuple[str, str], tuple[float, ...]] = OrderedDict()
        self._cache_lock = threading.Lock()

    @property
    def loaded(self) -> bool:
        return self._client is not None

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        with self._client_lock:
            if self._client is not None:
                return self._client
            if not self._api_key:
                raise EmbeddingModelError(
                    "GEMINI_API_KEY is not set; host the embedding backend with a Gemini key"
                )
            try:
                from google import genai
            except ImportError as exc:  # pragma: no cover - dependency is required at runtime
                raise EmbeddingModelError(
                    "google-genai is not installed; cannot use the Gemini embedder"
                ) from exc
            started = time.perf_counter()
            self._client = genai.Client(api_key=self._api_key)
            logger.info(
                "initialized Gemini embedding client for %s in %.2fs (dim=%d, batch_size=%d)",
                self.model_name,
                time.perf_counter() - started,
                self.dimension,
                self.batch_size,
            )
            return self._client

    def _cache_get(self, task_type: str, text: str) -> list[float] | None:
        if self.cache_size < 1:
            return None
        with self._cache_lock:
            cached = self._cache.get((task_type, text))
            if cached is None:
                return None
            self._cache.move_to_end((task_type, text))
            return list(cached)

    def _cache_put(self, task_type: str, text: str, vector: Sequence[float]) -> None:
        if self.cache_size < 1:
            return
        with self._cache_lock:
            self._cache[(task_type, text)] = tuple(float(value) for value in vector)
            self._cache.move_to_end((task_type, text))
            while len(self._cache) > self.cache_size:
                self._cache.popitem(last=False)

    def _request_batch(
        self,
        client: Any,
        texts: list[str],
        task_type: TaskType,
    ) -> list[list[float]]:
        from google.genai import types

        config = types.EmbedContentConfig(
            task_type=task_type,
            output_dimensionality=self.dimension,
        )
        response = client.models.embed_content(
            model=self.model_name,
            contents=texts,
            config=config,
        )
        embeddings = getattr(response, "embeddings", None) or []
        if len(embeddings) != len(texts):
            raise EmbeddingModelError(
                f"Gemini returned {len(embeddings)} embeddings for {len(texts)} inputs"
            )
        rows = np.asarray([list(_embedding_values(item)) for item in embeddings], dtype=np.float64)
        if rows.ndim != 2 or rows.shape[0] != len(texts):
            raise EmbeddingModelError(
                f"embedding backend returned shape {rows.shape} for {len(texts)} inputs"
            )
        if rows.shape[1] != self.dimension:
            raise EmbeddingModelError(
                f"embedding dimension {rows.shape[1]} does not match {self.dimension}"
            )
        if not np.isfinite(rows).all():
            raise EmbeddingModelError("embedding backend returned non-finite values")
        norms = np.linalg.norm(rows, axis=1)
        if not np.isfinite(norms).all() or (norms <= 0).any():
            raise EmbeddingModelError("embedding backend returned a zero-norm vector")
        normalized = rows / norms[:, None]
        return normalized.astype(float).tolist()

    def _embed_batch_with_retry(
        self,
        client: Any,
        texts: list[str],
        task_type: TaskType,
    ) -> list[list[float]]:
        attempts = self.max_retries + 1
        for attempt in range(attempts):
            try:
                return self._request_batch(client, texts, task_type)
            except EmbeddingModelError:
                raise
            except Exception as exc:
                transient = _is_transient(exc)
                if not transient or attempt >= attempts - 1:
                    status = _status_code(exc)
                    label = f" (status {status})" if status is not None else ""
                    raise EmbeddingModelError(
                        f"Gemini embedding request failed{label}: {exc}"
                    ) from exc
                delay = self.backoff_base_seconds * (2**attempt)
                logger.warning(
                    "Gemini embedding request failed (attempt %d/%d, status=%s); retrying in %.2fs",
                    attempt + 1,
                    attempts,
                    _status_code(exc),
                    delay,
                )
                self._sleep(delay)
        raise AssertionError("unreachable")  # pragma: no cover

    def encode(
        self,
        texts: Sequence[str],
        *,
        batch_size: int | None = None,
        task_type: TaskType = RETRIEVAL_DOCUMENT,
    ) -> list[list[float]]:
        if task_type not in (RETRIEVAL_DOCUMENT, RETRIEVAL_QUERY):
            raise ValueError(f"unsupported embedding task_type: {task_type}")
        if not texts:
            return []
        cleaned = _validate_texts(texts)
        effective_batch = self.batch_size if batch_size is None else int(batch_size)
        if effective_batch < 1:
            raise ValueError("batch_size must be at least 1")

        vectors: list[list[float] | None] = [None] * len(cleaned)
        missing_indices: list[int] = []
        missing_texts: list[str] = []
        for index, text in enumerate(cleaned):
            cached = self._cache_get(task_type, text)
            if cached is not None:
                vectors[index] = cached
            else:
                missing_indices.append(index)
                missing_texts.append(text)

        if missing_texts:
            client = self._get_client()
            for start in range(0, len(missing_texts), effective_batch):
                batch = missing_texts[start : start + effective_batch]
                embedded = self._embed_batch_with_retry(client, batch, task_type)
                if len(embedded) != len(batch):
                    raise EmbeddingModelError(
                        f"embedding backend returned {len(embedded)} vectors "
                        f"for {len(batch)} inputs"
                    )
                for offset, vector in enumerate(embedded):
                    position = start + offset
                    vectors[missing_indices[position]] = vector
                    self._cache_put(task_type, batch[offset], vector)

        return [vector for vector in vectors if vector is not None]


class MiniLMEmbedder:
    """Legacy CPU sentence-transformer, loaded only when explicitly selected."""

    def __init__(
        self,
        model_name: str = LEGACY_EMBEDDING_MODEL,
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
                "loading legacy embedding model %s on %s (cache: %s); "
                "requires the optional train extra",
                self.model_name,
                self.device,
                self.cache_dir,
            )
            started = time.perf_counter()
            try:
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

    def encode(
        self,
        texts: Sequence[str],
        *,
        batch_size: int | None = None,
        task_type: TaskType = RETRIEVAL_DOCUMENT,
    ) -> list[list[float]]:
        del task_type  # sentence-transformers is symmetric; kept for protocol compatibility
        if not texts:
            return []
        cleaned = _validate_texts(texts)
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


@lru_cache(maxsize=8)
def _cached_gemini_embedder(
    model_name: str,
    api_key: str | None,
    dimension: int,
    batch_size: int,
    max_retries: int,
    backoff_base_seconds: float,
    cache_size: int,
) -> GeminiEmbedder:
    return GeminiEmbedder(
        model_name,
        api_key=api_key,
        dimension=dimension,
        batch_size=batch_size,
        max_retries=max_retries,
        backoff_base_seconds=backoff_base_seconds,
        cache_size=cache_size,
    )


@lru_cache(maxsize=4)
def _cached_minilm_embedder(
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


def get_embedder(settings: Settings) -> GeminiEmbedder | MiniLMEmbedder:
    """Return the process-wide embedder for these settings."""

    if settings.rag_embedding_provider == "minilm":
        return _cached_minilm_embedder(
            settings.rag_embedding_model,
            str(settings.resolved_embedding_cache_dir()),
            settings.rag_embedding_device,
            settings.rag_embedding_batch_size,
        )
    return _cached_gemini_embedder(
        settings.rag_embedding_model,
        settings.gemini_api_key,
        settings.rag_embedding_dimension,
        settings.rag_embedding_batch_size,
        settings.rag_embedding_max_retries,
        settings.rag_embedding_backoff_base_seconds,
        settings.rag_embedding_cache_size,
    )


def reset_embedder_cache() -> None:
    """Drop cached wrappers (used by tests and future model switches)."""

    _cached_gemini_embedder.cache_clear()
    _cached_minilm_embedder.cache_clear()
