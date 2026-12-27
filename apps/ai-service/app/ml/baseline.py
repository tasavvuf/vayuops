"""Rule baseline: score the trailing 12-hour window with the threshold rubric.

This is the benchmark the PyTorch model has to beat. It looks at the same
trailing window the model sees, computes the hourly rubric indicators (3h
precipitation, 6h pressure drop, gusts, sustained wind, heat, visibility), and
takes the worst class and highest intensity over the last 12 hours. It does not
forecast: an event that already ended in the window still counts, and an event
that has not started yet is invisible to it.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from app.ml.features import FEATURE_ROWS, WINDOW_HOURS, to_hourly_grid
from app.ml.rubric import classify_indicators, hourly_indicators, resolve_thresholds


def baseline_from_rows(
    rows: Sequence[Any],
    thresholds: Mapping[str, Any] | None = None,
    *,
    already_grid: bool = False,
) -> dict[str, float | int]:
    """Return ``rule_baseline_class`` (0/1/2) and ``rule_baseline_score`` (0..1).

    ``rows`` may be raw hourly rows (any order) or an hourly grid when
    ``already_grid`` is set. The last row is treated as the current hour. Up to
    6 rows before the window are used so the first hour of the 12-hour window
    still has a full 6-hour pressure difference when the data is available.
    """

    grid = list(rows) if already_grid else to_hourly_grid(rows)
    if not grid:
        raise ValueError("cannot score an empty weather window")

    resolved = resolve_thresholds(thresholds)
    recent = grid[-FEATURE_ROWS:]
    window_indicators = hourly_indicators(recent)[-WINDOW_HOURS:]

    rule_class = 0
    score = 0.0
    for indicators in window_indicators:
        hour_class, hour_score = classify_indicators(indicators, resolved)
        rule_class = max(rule_class, hour_class)
        score = max(score, hour_score)
    return {
        "rule_baseline_class": int(rule_class),
        "rule_baseline_score": float(score),
    }
