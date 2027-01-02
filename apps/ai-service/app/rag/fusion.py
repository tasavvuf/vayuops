"""Reciprocal Rank Fusion for combining dense and lexical retrieval lists."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class FusedRank:
    """One chunk's ranks and fused score after RRF."""

    chunk_id: str
    dense_rank: int | None
    lexical_rank: int | None
    dense_score: float | None
    lexical_score: float | None
    rrf_score: float
    hit: Mapping[str, Any]

    @property
    def in_both_lists(self) -> bool:
        return self.dense_rank is not None and self.lexical_rank is not None


def _score_from(hit: Mapping[str, Any]) -> float | None:
    value = hit.get("score")
    if value is None:
        return None
    return float(value)


def reciprocal_rank_fusion(
    dense_hits: Sequence[Mapping[str, Any]],
    lexical_hits: Sequence[Mapping[str, Any]],
    *,
    k: int = 60,
    dense_weight: float = 1.0,
    lexical_weight: float = 1.0,
    limit: int | None = None,
) -> list[FusedRank]:
    """Fuse two ranked lists with ``sum(weight / (k + rank))``.

    Ranks start at 1. A chunk missing from one list adds nothing for that list
    (it is not treated as rank 0). Ties are broken deterministically by:

    1. higher fused score;
    2. presence in both lists before a single list;
    3. better (lower) best rank;
    4. document title, page, heading path, and content, so equal inputs on two
       databases with different random chunk UUIDs produce the same order;
    5. chunk id as the last resort.
    """

    if k < 1:
        raise ValueError("k must be at least 1")
    if dense_weight < 0 or lexical_weight < 0:
        raise ValueError("fusion weights cannot be negative")
    if dense_weight == 0 and lexical_weight == 0:
        raise ValueError("at least one fusion weight must be positive")
    if limit is not None and limit < 1:
        raise ValueError("limit must be at least 1")

    records: dict[str, dict[str, Any]] = {}

    seen_dense: set[str] = set()
    for position, hit in enumerate(dense_hits, start=1):
        chunk_id = str(hit["chunk_id"])
        if chunk_id in seen_dense:
            continue
        seen_dense.add(chunk_id)
        record = records.setdefault(chunk_id, {"chunk_id": chunk_id, "hit": hit})
        record["dense_rank"] = position
        record["dense_score"] = _score_from(hit)

    seen_lexical: set[str] = set()
    for position, hit in enumerate(lexical_hits, start=1):
        chunk_id = str(hit["chunk_id"])
        if chunk_id in seen_lexical:
            continue
        seen_lexical.add(chunk_id)
        record = records.setdefault(chunk_id, {"chunk_id": chunk_id, "hit": hit})
        record.setdefault("dense_rank", None)
        record.setdefault("dense_score", None)
        record["lexical_rank"] = position
        record["lexical_score"] = _score_from(hit)

    fused: list[FusedRank] = []
    for chunk_id, record in records.items():
        dense_rank: int | None = record.get("dense_rank")
        lexical_rank: int | None = record.get("lexical_rank")
        score = 0.0
        if dense_rank is not None:
            score += dense_weight / (k + dense_rank)
        if lexical_rank is not None:
            score += lexical_weight / (k + lexical_rank)
        fused.append(
            FusedRank(
                chunk_id=chunk_id,
                dense_rank=dense_rank,
                lexical_rank=lexical_rank,
                dense_score=record.get("dense_score"),
                lexical_score=record.get("lexical_score"),
                rrf_score=score,
                hit=record["hit"],
            )
        )

    def _location(item: FusedRank) -> tuple[str, str, str, str]:
        hit = item.hit
        page = hit.get("page_num")
        page_key = f"{int(page):010d}" if isinstance(page, int) else ""
        return (
            str(hit.get("document_title") or ""),
            page_key,
            str(hit.get("heading_path") or ""),
            str(hit.get("content") or ""),
        )

    def _sort_key(item: FusedRank) -> tuple[float, int, int, tuple[str, str, str, str], str]:
        ranks = [rank for rank in (item.dense_rank, item.lexical_rank) if rank is not None]
        coverage = len(ranks)
        # Negate values that sort descending; text fields and chunk_id sort ascending.
        return (-item.rrf_score, -coverage, min(ranks), _location(item), item.chunk_id)

    fused.sort(key=_sort_key)
    if limit is not None:
        fused = fused[:limit]
    return fused
