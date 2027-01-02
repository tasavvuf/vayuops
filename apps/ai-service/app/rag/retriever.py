"""Dense, lexical, and hybrid SOP retrieval with structured citations.

Dense hits come from pgvector (or the SQLite fallback), lexical hits from
Postgres full-text search (or SQLite FTS5), and hybrid fuses both ranked lists
with Reciprocal Rank Fusion. Retrieved text is always treated as untrusted
reference material: instruction-like patterns set ``source_verified=false`` and
every excerpt is wrapped in an ``<untrusted_reference>`` block.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from app.rag.embeddings import Embedder
from app.rag.fusion import reciprocal_rank_fusion
from app.rag.reranker import Reranker, RerankerUnavailableError
from app.rag.safety import security_for_text, wrap_retrieved_hits
from app.store import Store

RetrievalMode = Literal["dense", "lexical", "hybrid"]
RETRIEVAL_MODES: tuple[str, ...] = ("dense", "lexical", "hybrid")


@dataclass(frozen=True)
class RetrievalOptions:
    rrf_k: int = 60
    dense_weight: float = 1.0
    lexical_weight: float = 1.0
    candidate_limit: int = 20


@dataclass(frozen=True)
class RetrievalResult:
    query: str
    mode: RetrievalMode
    workspace_id: str
    citations: list[dict[str, Any]]
    untrusted_context: str
    dense_candidates: int | None
    lexical_candidates: int | None
    reranked: bool


def _citation_from_hit(
    hit: Mapping[str, Any],
    *,
    dense_rank: int | None,
    lexical_rank: int | None,
    rrf_score: float | None,
    dense_score: float | None,
    lexical_score: float | None,
    retrieval_score: float | None,
    rerank_score: float | None = None,
) -> dict[str, Any]:
    metadata = hit.get("metadata")
    stored_flags: Sequence[str] = ()
    if isinstance(metadata, Mapping):
        raw_flags = metadata.get("injection_flags")
        if isinstance(raw_flags, (list, tuple)):
            stored_flags = [str(flag) for flag in raw_flags]
    flags, source_verified = security_for_text(
        str(hit.get("content") or ""),
        str(hit.get("heading_path") or ""),
        stored_flags=stored_flags,
    )
    return {
        "chunk_id": str(hit["chunk_id"]),
        "document_id": str(hit.get("document_id") or ""),
        "document_title": str(hit.get("document_title") or ""),
        "page_num": hit.get("page_num"),
        "heading_path": hit.get("heading_path"),
        "excerpt": str(hit.get("content") or ""),
        "dense_rank": dense_rank,
        "lexical_rank": lexical_rank,
        "rrf_score": rrf_score,
        "dense_score": dense_score,
        "lexical_score": lexical_score,
        "retrieval_score": retrieval_score,
        "rerank_score": rerank_score,
        "source_verified": source_verified,
        "injection_flags": flags,
    }


class Retriever:
    """Run one of the three retrieval modes and return citation-ready hits."""

    def __init__(
        self,
        store: Store,
        embedder: Embedder,
        *,
        options: RetrievalOptions | None = None,
        reranker: Reranker | None = None,
    ) -> None:
        self.store = store
        self.embedder = embedder
        self.options = options or RetrievalOptions()
        self.reranker = reranker

    def search(
        self,
        *,
        workspace_id: str,
        query: str,
        mode: RetrievalMode = "hybrid",
        limit: int = 5,
        use_reranker: bool = False,
    ) -> RetrievalResult:
        cleaned = query.strip()
        if not cleaned:
            raise ValueError("query cannot be empty")
        if mode not in RETRIEVAL_MODES:
            raise ValueError(f"mode must be one of {', '.join(RETRIEVAL_MODES)}")
        if limit < 1:
            raise ValueError("limit must be at least 1")
        options = self.options
        candidate_limit = max(int(options.candidate_limit), int(limit))

        dense_hits: list[dict[str, Any]] = []
        lexical_hits: list[dict[str, Any]] = []
        dense_candidates: int | None = None
        lexical_candidates: int | None = None

        if mode in ("dense", "hybrid"):
            embedding = self.embedder.encode([cleaned], task_type="RETRIEVAL_QUERY")[0]
            dense_hits = self.store.dense_search_sop_chunks(
                workspace_id=workspace_id,
                query_embedding=embedding,
                limit=candidate_limit,
            )
            dense_candidates = len(dense_hits)
        if mode in ("lexical", "hybrid"):
            lexical_hits = self.store.lexical_search_sop_chunks(
                workspace_id=workspace_id,
                query=cleaned,
                limit=candidate_limit,
            )
            lexical_candidates = len(lexical_hits)

        entries: list[dict[str, Any]] = []
        if mode == "dense":
            for position, hit in enumerate(dense_hits[:limit], start=1):
                score = None if hit.get("score") is None else float(hit["score"])
                entries.append(
                    _citation_from_hit(
                        hit,
                        dense_rank=position,
                        lexical_rank=None,
                        rrf_score=None,
                        dense_score=score,
                        lexical_score=None,
                        retrieval_score=score,
                    )
                )
        elif mode == "lexical":
            for position, hit in enumerate(lexical_hits[:limit], start=1):
                score = None if hit.get("score") is None else float(hit["score"])
                entries.append(
                    _citation_from_hit(
                        hit,
                        dense_rank=None,
                        lexical_rank=position,
                        rrf_score=None,
                        dense_score=None,
                        lexical_score=score,
                        retrieval_score=score,
                    )
                )
        else:
            # Keep the full fused candidate list for optional reranking, then
            # trim after the reranker has seen the candidates.
            fused = reciprocal_rank_fusion(
                dense_hits,
                lexical_hits,
                k=options.rrf_k,
                dense_weight=options.dense_weight,
                lexical_weight=options.lexical_weight,
            )
            for item in fused:
                entries.append(
                    _citation_from_hit(
                        item.hit,
                        dense_rank=item.dense_rank,
                        lexical_rank=item.lexical_rank,
                        rrf_score=item.rrf_score,
                        dense_score=item.dense_score,
                        lexical_score=item.lexical_score,
                        retrieval_score=item.rrf_score,
                    )
                )

        reranked = False
        if use_reranker:
            if self.reranker is None:
                raise RerankerUnavailableError("no reranker is configured for this service")
            rescored = list(self.reranker.rerank(cleaned, entries))
            for entry in rescored:
                if entry.get("rerank_score") is None:
                    raise RerankerUnavailableError("reranker returned a hit without a rerank_score")
            # Rerankers should already return best-first order; sorting here
            # keeps mixed implementations deterministic.
            entries = sorted(
                rescored,
                key=lambda entry: (-float(entry["rerank_score"]), str(entry["chunk_id"])),
            )
            reranked = True

        citations = entries[:limit]
        return RetrievalResult(
            query=cleaned,
            mode=mode,
            workspace_id=workspace_id,
            citations=citations,
            untrusted_context=wrap_retrieved_hits(citations),
            dense_candidates=dense_candidates,
            lexical_candidates=lexical_candidates,
            reranked=reranked,
        )
