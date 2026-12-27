"""Threshold rubric shared by the rule baseline and the training labels.

The keys mirror the ``risk_thresholds`` JSON stored on ``monitored_sites``. Each
metric has a watch threshold and a severe threshold:

- A metric at or beyond its severe threshold raises the hour to class 2.
- A metric at or beyond its watch threshold raises the hour to class 1.
- Otherwise the hour is class 0 (nominal).

The intensity score sits in [0, 1] and moves continuously across both thresholds
(0.25 at watch, 0.5 at severe) so the baseline can be ranked with ROC-AUC, not
only judged as a hard classifier. Labels built from this rubric describe threshold
crossings in historical forecast archives, not real-world incident outcomes.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

DEFAULT_RISK_THRESHOLDS: dict[str, float] = {
    "wind_gust_watch_kmh": 60.0,
    "wind_gust_severe_kmh": 90.0,
    "wind_watch_kmh": 40.0,
    "wind_severe_kmh": 60.0,
    "precip_3h_watch_mm": 20.0,
    "precip_3h_severe_mm": 45.0,
    "pressure_drop_6h_watch_hpa": 6.0,
    "pressure_drop_6h_severe_hpa": 12.0,
    "heat_watch_c": 38.0,
    "heat_severe_c": 42.0,
    "visibility_watch_m": 2000.0,
    "visibility_severe_m": 500.0,
}

# Pairs where a larger value is worse, and the low-visibility pair where smaller is worse.
_HIGH_IS_BAD_PAIRS: tuple[tuple[str, str, str], ...] = (
    ("wind_gust_kmh", "wind_gust_watch_kmh", "wind_gust_severe_kmh"),
    ("wind_kmh", "wind_watch_kmh", "wind_severe_kmh"),
    ("precip_3h_mm", "precip_3h_watch_mm", "precip_3h_severe_mm"),
    ("pressure_drop_6h_hpa", "pressure_drop_6h_watch_hpa", "pressure_drop_6h_severe_hpa"),
    ("temp_c", "heat_watch_c", "heat_severe_c"),
)
_LOW_IS_BAD_PAIR = ("visibility_m", "visibility_watch_m", "visibility_severe_m")


@dataclass(frozen=True)
class HourIndicators:
    wind_gust_kmh: float | None
    wind_kmh: float | None
    precip_3h_mm: float | None
    pressure_drop_6h_hpa: float | None
    temp_c: float | None
    visibility_m: float | None


def _finite(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def resolve_thresholds(overrides: Mapping[str, Any] | None = None) -> dict[str, float]:
    """Merge per-site overrides into the defaults and check their ordering."""

    resolved = dict(DEFAULT_RISK_THRESHOLDS)
    if overrides:
        for key, value in overrides.items():
            if key not in resolved:
                raise ValueError(f"unknown risk threshold: {key}")
            if value is None:
                continue
            number = _finite(value)
            if number is None:
                raise ValueError(f"risk threshold {key} must be a finite number")
            resolved[key] = number

    for _, watch_key, severe_key in _HIGH_IS_BAD_PAIRS:
        if resolved[watch_key] >= resolved[severe_key]:
            raise ValueError(f"{watch_key} must be lower than {severe_key}")
    visibility_watch = resolved["visibility_watch_m"]
    visibility_severe = resolved["visibility_severe_m"]
    if not 0 < visibility_severe < visibility_watch:
        raise ValueError("visibility_severe_m must be positive and lower than visibility_watch_m")
    return resolved


def hourly_indicators(rows: Sequence[Mapping[str, Any]]) -> list[HourIndicators]:
    """Compute per-hour rubric inputs for chronologically ordered hourly rows.

    ``precip_3h_mm`` is the sum of precipitation over the hour and the two before
    it. ``pressure_drop_6h_hpa`` is pressure six hours earlier minus current
    pressure, so a positive value is a falling barometer. Either is ``None`` when
    the rows do not reach far enough back or a required value is missing.
    """

    gusts = [_finite(row.get("wind_gust_kmh")) for row in rows]
    winds = [_finite(row.get("wind_kmh")) for row in rows]
    precips = [_finite(row.get("precip_mm")) for row in rows]
    pressures = [_finite(row.get("pressure_hpa")) for row in rows]
    temps = [_finite(row.get("temp_c")) for row in rows]
    visibilities = [_finite(row.get("visibility_m")) for row in rows]

    indicators: list[HourIndicators] = []
    for index in range(len(rows)):
        precip_window = precips[index - 2 : index + 1] if index >= 2 else []
        precip_3h = (
            float(sum(precip_window))
            if len(precip_window) == 3 and all(value is not None for value in precip_window)
            else None
        )
        pressure_now = pressures[index]
        pressure_before = pressures[index - 6] if index >= 6 else None
        pressure_drop = (
            float(pressure_before - pressure_now)
            if pressure_now is not None and pressure_before is not None
            else None
        )
        indicators.append(
            HourIndicators(
                wind_gust_kmh=gusts[index],
                wind_kmh=winds[index],
                precip_3h_mm=precip_3h,
                pressure_drop_6h_hpa=pressure_drop,
                temp_c=temps[index],
                visibility_m=visibilities[index],
            )
        )
    return indicators


def _high_is_bad_component(value: float, watch: float, severe: float) -> tuple[int, float]:
    if value >= severe:
        return 2, 0.5 + 0.5 * min(1.0, (value - severe) / severe)
    if value >= watch:
        return 1, 0.25 + 0.25 * (value - watch) / (severe - watch)
    return 0, 0.25 * max(0.0, min(1.0, value / watch))


def _low_is_bad_component(value: float, watch: float, severe: float) -> tuple[int, float]:
    if value <= severe:
        return 2, 0.5 + 0.5 * min(1.0, max(0.0, (severe - value) / severe))
    if value <= watch:
        return 1, 0.25 + 0.25 * (watch - value) / (watch - severe)
    return 0, 0.25 * max(0.0, min(1.0, watch / value))


def classify_indicators(
    indicators: HourIndicators,
    thresholds: Mapping[str, float],
) -> tuple[int, float]:
    """Return (rule class 0/1/2, continuous intensity 0..1) for one hour."""

    components: list[tuple[int, float]] = []
    for attribute, watch_key, severe_key in _HIGH_IS_BAD_PAIRS:
        value = getattr(indicators, attribute)
        if value is not None:
            components.append(
                _high_is_bad_component(value, thresholds[watch_key], thresholds[severe_key])
            )

    visibility = indicators.visibility_m
    if visibility is not None:
        components.append(
            _low_is_bad_component(
                visibility,
                thresholds["visibility_watch_m"],
                thresholds["visibility_severe_m"],
            )
        )

    if not components:
        return 0, 0.0
    return max(item[0] for item in components), max(item[1] for item in components)


def score_hourly_series(
    rows: Sequence[Mapping[str, Any]],
    thresholds: Mapping[str, Any] | None = None,
) -> tuple[list[int], list[float]]:
    """Score an hourly series, returning parallel class and intensity lists."""

    resolved = resolve_thresholds(thresholds)
    classes: list[int] = []
    scores: list[float] = []
    for indicators in hourly_indicators(rows):
        rule_class, score = classify_indicators(indicators, resolved)
        classes.append(rule_class)
        scores.append(score)
    return classes, scores
