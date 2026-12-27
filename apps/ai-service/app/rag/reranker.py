"""Optional cross-encoder reranker, loaded only when a request asks for it.

The default dense + lexical RRF path needs a single ~90 MB MiniLM embedder.
Reranking adds a second transformer pass over the top candidates, so it stays
off by default (``use_reranker=false``) on an 8 GB laptop. The model loads
lazily on the first reranked request and is reused afterwards.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Mapping, Sequence
from functools import lru_cache
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from app.config import Settings

logger = logging.getLogger(__name__)

DEFAULT_RERANKER_MODEL = "cross-encoder/ms-marco-MiniLM-L-6-v2"


class RerankerUnavailableError(RuntimeError):
    """Raised when the optional reranker cannot be loaded or scored."""


class Reranker(Protocol):
    model_name: str

    def rerank(self, query: str, hits: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]: ...


class CrossEncoderReranker:
    """Lazy cross-encoder that scores (query, excerpt) pairs."""

    def __init__(
        self,
        model_name: str = DEFAULT_RERANKER_MODEL,
        *,
        cache_dir: Path | str,
        device: str = "cpu",
        batch_size: int = 16,
    ) -> None:
        self.model_name = model_name
        self.cache_dir = Path(cache_dir)
        self.device = device
        self.batch_size = batch_size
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
                "loading reranker model %s on %s (cache: %s); "
                "this is opt-in and adds a second transformer to RAM",
                self.model_name,
                self.device,
                self.cache_dir,
            )
            started = time.perf_counter()
            try:
                from sentence_transformers import CrossEncoder

                model = CrossEncoder(
                    self.model_name,
                    device=self.device,
                    cache_folder=str(self.cache_dir),
                )
            except Exception as exc:
                logger.exception("failed to load reranker model %s", self.model_name)
                raise RerankerUnavailableError(
                    f"could not load reranker model {self.model_name}: {exc}"
                ) from exc
            self._model = model
            logger.info(
                "reranker model %s loaded in %.1fs",
                self.model_name,
                time.perf_counter() - started,
            )
            return model

    def rerank(self, query: str, hits: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
        if not hits:
            return []
        model = self._load()
        pairs = [
            (
                query,
                "\n".join(
                    part
                    for part in (str(hit.get("heading_path") or ""), str(hit.get("excerpt") or ""))
                    if part
                ),
            )
            for hit in hits
        ]
        try:
            raw_scores = model.predict(
                pairs,
                batch_size=self.batch_size,
                show_progress_bar=False,
            )
        except Exception as exc:
            raise RerankerUnavailableError(f"reranker failed: {exc}") from exc
        scores = np.asarray(raw_scores, dtype=np.float64).reshape(-1)
        if scores.shape[0] != len(hits) or not np.isfinite(scores).all():
            raise RerankerUnavailableError("reranker returned an invalid score array")
        scored: list[dict[str, Any]] = []
        for hit, score in zip(hits, scores.tolist(), strict=True):
            updated = dict(hit)
            updated["rerank_score"] = float(score)
            scored.append(updated)
        scored.sort(key=lambda item: (-float(item["rerank_score"]), str(item["chunk_id"])))
        return scored


@lru_cache(maxsize=2)
def _cached_reranker(
    model_name: str,
    cache_dir: str,
    device: str,
    batch_size: int,
) -> CrossEncoderReranker:
    return CrossEncoderReranker(
        model_name,
        cache_dir=cache_dir,
        device=device,
        batch_size=batch_size,
    )


def get_reranker(settings: Settings) -> CrossEncoderReranker:
    """Return the process-wide lazy reranker for these settings."""

    return _cached_reranker(
        settings.rag_reranker_model,
        str(settings.resolved_embedding_cache_dir()),
        settings.rag_embedding_device,
        settings.rag_reranker_batch_size,
    )


def reset_reranker_cache() -> None:
    _cached_reranker.cache_clear()
