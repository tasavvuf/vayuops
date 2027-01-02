import math

import pytest

from app.rag.fusion import reciprocal_rank_fusion


def _hit(chunk_id: str, score: float | None = None) -> dict:
    payload = {"chunk_id": chunk_id, "content": f"text for {chunk_id}"}
    if score is not None:
        payload["score"] = score
    return payload


def _ids(fused) -> list[str]:
    return [item.chunk_id for item in fused]


def test_rrf_math_matches_hand_calculation() -> None:
    dense = [_hit("a", 0.9), _hit("b", 0.8), _hit("c", 0.7)]
    lexical = [_hit("b", 12.0), _hit("c", 5.0), _hit("d", 1.0)]
    fused = reciprocal_rank_fusion(dense, lexical, k=60)

    by_id = {item.chunk_id: item for item in fused}
    assert math.isclose(by_id["b"].rrf_score, 1 / 62 + 1 / 61)
    assert math.isclose(by_id["c"].rrf_score, 1 / 63 + 1 / 62)
    assert math.isclose(by_id["a"].rrf_score, 1 / 61)
    assert math.isclose(by_id["d"].rrf_score, 1 / 63)
    assert by_id["b"].dense_rank == 2
    assert by_id["b"].lexical_rank == 1
    assert by_id["b"].dense_score == 0.8
    assert by_id["b"].lexical_score == 12.0
    assert by_id["a"].lexical_rank is None
    assert by_id["a"].lexical_score is None
    assert by_id["d"].dense_rank is None
    assert by_id["d"].dense_score is None
    assert _ids(fused) == ["b", "c", "a", "d"]
    assert fused[0].in_both_lists is True
    assert by_id["a"].in_both_lists is False


def test_missing_from_one_list_adds_nothing_and_ties_are_deterministic() -> None:
    # Same rank and same weight in different lists gives the same RRF score.
    dense_only = [_hit("dense-a")]
    lexical_only = [_hit("lex-b")]
    tied = reciprocal_rank_fusion(dense_only, lexical_only, k=60)
    assert _ids(tied) == ["dense-a", "lex-b"]
    assert math.isclose(tied[0].rrf_score, tied[1].rrf_score)
    assert tied[0].dense_rank == 1 and tied[0].lexical_rank is None
    assert tied[1].lexical_rank == 1 and tied[1].dense_rank is None

    # Reversing input list names keeps the content tie-break stable.
    tied_again = reciprocal_rank_fusion([_hit("lex-b")], [_hit("dense-a")], k=60)
    assert _ids(tied_again) == ["dense-a", "lex-b"]

    # Different random chunk UUIDs on another database must not flip RRF ties.
    canonical = {
        "chunk_id": "zzz-last-by-uuid",
        "document_title": "Port High Wind Operations SOP",
        "page_num": 2,
        "heading_path": "2. Warning levels > 2.2 CRANE-L2",
        "content": "CRANE-L2 suspends crane work at 60 km/h.",
    }
    other = {
        "chunk_id": "aaa-first-by-uuid",
        "document_title": "Port High Wind Operations SOP",
        "page_num": 2,
        "heading_path": "2. Warning levels > 2.3 CRANE-L3",
        "content": "CRANE-L3 closes the berth at 90 km/h.",
    }
    reordered = reciprocal_rank_fusion([other], [canonical], k=60)
    assert [item.hit["heading_path"] for item in reordered] == [
        "2. Warning levels > 2.2 CRANE-L2",
        "2. Warning levels > 2.3 CRANE-L3",
    ]

    # A chunk in both lists wins a tie against two single-list chunks because
    # its score is the sum of both contributions.
    both = reciprocal_rank_fusion([_hit("x"), _hit("y")], [_hit("y")], k=60)
    assert _ids(both)[0] == "y"
    assert math.isclose(both[0].rrf_score, 1 / 62 + 1 / 61)

    # Equal scores but different coverage: two-list hit comes first.
    same_score = reciprocal_rank_fusion(
        [_hit("solo"), _hit("pair")],
        [_hit("pair")],
        k=1,
        dense_weight=0.0,
        lexical_weight=1.0,
    )
    # With dense weight zero, "solo" has score 0 and must stay below pair.
    assert _ids(same_score) == ["pair", "solo"]
    assert same_score[1].rrf_score == 0.0


def test_rrf_weights_k_and_limit_are_configurable() -> None:
    dense = [_hit("d1"), _hit("d2")]
    lexical = [_hit("l1"), _hit("l2")]
    weighted = reciprocal_rank_fusion(dense, lexical, k=10, dense_weight=2.0, lexical_weight=1.0)
    by_id = {item.chunk_id: item for item in weighted}
    assert math.isclose(by_id["d1"].rrf_score, 2.0 / 11)
    assert math.isclose(by_id["l1"].rrf_score, 1.0 / 11)
    assert _ids(weighted) == ["d1", "d2", "l1", "l2"]

    unlimited = reciprocal_rank_fusion(dense, lexical, k=60)
    limited = reciprocal_rank_fusion(dense, lexical, k=60, limit=2)
    assert len(limited) == 2
    assert _ids(limited) == _ids(unlimited)[:2]

    # Smaller k puts more weight on top ranks; larger k flattens the curve.
    assert 1 / 11 - 1 / 12 > 1 / 61 - 1 / 62


def test_rrf_ignores_duplicate_ids_within_a_list_and_validates_inputs() -> None:
    fused = reciprocal_rank_fusion(
        [_hit("a", 0.9), _hit("a", 0.1), _hit("b", 0.5)],
        [],
    )
    assert _ids(fused) == ["a", "b"]
    a = fused[0]
    assert a.dense_rank == 1
    assert a.dense_score == 0.9

    with pytest.raises(ValueError, match="k must be"):
        reciprocal_rank_fusion([], [], k=0)
    with pytest.raises(ValueError, match="cannot be negative"):
        reciprocal_rank_fusion([], [], dense_weight=-1.0)
    with pytest.raises(ValueError, match="at least one fusion weight"):
        reciprocal_rank_fusion([], [], dense_weight=0.0, lexical_weight=0.0)
    with pytest.raises(ValueError, match="limit"):
        reciprocal_rank_fusion([], [], limit=0)
    assert reciprocal_rank_fusion([], []) == []
