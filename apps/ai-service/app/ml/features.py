"""Feature preparation for the disruption risk model.

A sample ends at an hourly timestamp ``t`` and looks at the trailing 12 hours
(plus 6 hours of context so the 3h precipitation sum and 6h pressure drop are
defined for every hour in the window). The label is the worst rubric class over
the 12 hours *after* ``t``: rows t+1 through t+12. Nothing after ``t`` enters the
feature vector.

Training samples are taken every 3 hours. That keeps the rows balanced across
times of day and keeps the matrix small on CPU.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from app.ml.rubric import hourly_indicators, score_hourly_series

WINDOW_HOURS = 12
CONTEXT_HOURS = 6
FEATURE_ROWS = WINDOW_HOURS + CONTEXT_HOURS
LABEL_HORIZON_HOURS = 12
SAMPLE_STRIDE_HOURS = 3

FEATURE_NAMES: tuple[str, ...] = (
    "wind_gust_max_kmh",
    "wind_gust_mean_kmh",
    "wind_gust_trend_kmh",
    "wind_speed_max_kmh",
    "wind_speed_trend_kmh",
    "precip_3h_max_mm",
    "precip_12h_sum_mm",
    "pressure_min_hpa",
    "pressure_drop_6h_max_hpa",
    "pressure_trend_6h_hpa",
    "temp_max_c",
    "temp_trend_c",
    "visibility_min_m",
    "visibility_mean_m",
    "weather_code_max",
    "convective_hours",
    "hour_sin",
    "hour_cos",
    "day_of_year_sin",
    "day_of_year_cos",
)
N_FEATURES = len(FEATURE_NAMES)

_VALUE_FIELDS = (
    "temp_c",
    "wind_kmh",
    "wind_gust_kmh",
    "precip_mm",
    "pressure_hpa",
    "visibility_m",
)


@dataclass(frozen=True)
class TrainingWindow:
    window_end: datetime
    features: tuple[float, ...]
    label: int
    baseline_class: int
    baseline_score: float


def _finite(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _parse_timestamp(value: Any) -> datetime:
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str):
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        parsed = datetime.fromisoformat(text)
    else:
        raise ValueError(
            f"observed_at must be a datetime or ISO string, got {type(value).__name__}"
        )
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC).replace(minute=0, second=0, microsecond=0)


def _empty_row(observed_at: datetime) -> dict[str, Any]:
    return {
        "observed_at": observed_at,
        "temp_c": None,
        "wind_kmh": None,
        "wind_gust_kmh": None,
        "precip_mm": None,
        "pressure_hpa": None,
        "visibility_m": None,
        "weather_code": None,
    }


def normalize_rows(rows: Sequence[Any]) -> list[dict[str, Any]]:
    """Normalize hourly rows from ORM-less dicts or Pydantic objects.

    Timestamps are snapped down to the hour in UTC, rows are sorted oldest to
    newest, and duplicate timestamps keep the last row. Missing or non-finite
    numbers become ``None``.
    """

    normalized: dict[datetime, dict[str, Any]] = {}
    for item in rows:
        row: Mapping[str, Any]
        if isinstance(item, Mapping):
            row = item
        elif hasattr(item, "model_dump"):
            row = item.model_dump()
        else:
            raise ValueError(f"unsupported row type: {type(item).__name__}")
        observed_raw = row.get("observed_at", row.get("time"))
        if observed_raw is None:
            raise ValueError("row is missing observed_at")
        observed_at = _parse_timestamp(observed_raw)
        weather_code_raw = _finite(row.get("weather_code"))
        normalized[observed_at] = {
            "observed_at": observed_at,
            "temp_c": _finite(row.get("temp_c")),
            "wind_kmh": _finite(row.get("wind_kmh")),
            "wind_gust_kmh": _finite(row.get("wind_gust_kmh")),
            "precip_mm": _finite(row.get("precip_mm")),
            "pressure_hpa": _finite(row.get("pressure_hpa")),
            "visibility_m": _finite(row.get("visibility_m")),
            "weather_code": None if weather_code_raw is None else int(weather_code_raw),
        }
    return [normalized[key] for key in sorted(normalized)]


def to_hourly_grid(rows: Sequence[Any]) -> list[dict[str, Any]]:
    """Place normalized rows on a contiguous hourly grid, filling gaps with None rows."""

    normalized = normalize_rows(rows)
    if not normalized:
        return []
    by_hour = {row["observed_at"]: row for row in normalized}
    cursor = normalized[0]["observed_at"]
    last = normalized[-1]["observed_at"]
    grid: list[dict[str, Any]] = []
    while cursor <= last:
        grid.append(by_hour.get(cursor) or _empty_row(cursor))
        cursor += timedelta(hours=1)
    return grid


def _defined(values: Sequence[float | None]) -> list[float]:
    return [value for value in values if value is not None and math.isfinite(value)]


def _max_or_nan(values: Sequence[float | None]) -> float:
    defined = _defined(values)
    return max(defined) if defined else math.nan


def _min_or_nan(values: Sequence[float | None]) -> float:
    defined = _defined(values)
    return min(defined) if defined else math.nan


def _mean_or_nan(values: Sequence[float | None]) -> float:
    defined = _defined(values)
    return sum(defined) / len(defined) if defined else math.nan


def _trend(values: Sequence[float | None], edge: int = 3) -> float:
    """Mean of the last ``edge`` values minus the mean of the first ``edge`` values."""

    if len(values) < edge * 2:
        return math.nan
    start = _mean_or_nan(values[:edge])
    end = _mean_or_nan(values[-edge:])
    if math.isnan(start) or math.isnan(end):
        return math.nan
    return end - start


def compute_features(rows: Sequence[Mapping[str, Any]]) -> dict[str, float]:
    """Compute the feature dict from an hourly, chronologically sorted slice.

    ``rows`` must already be on an hourly grid (see ``to_hourly_grid``). The last
    12 rows are the active window; up to 6 rows before them provide context. At
    least 12 rows are required.
    """

    if len(rows) < WINDOW_HOURS:
        raise ValueError(f"at least {WINDOW_HOURS} hourly rows are required, got {len(rows)}")
    recent = list(rows[-FEATURE_ROWS:])
    window = recent[-WINDOW_HOURS:]
    indicators = hourly_indicators(recent)[-WINDOW_HOURS:]

    gusts = [row.get("wind_gust_kmh") for row in window]
    winds = [row.get("wind_kmh") for row in window]
    precips = _defined([row.get("precip_mm") for row in window])
    pressures = [row.get("pressure_hpa") for row in window]
    temps = [row.get("temp_c") for row in window]
    visibilities = [row.get("visibility_m") for row in window]
    codes = [row.get("weather_code") for row in window]
    defined_codes = [int(code) for code in codes if code is not None]

    window_end = window[-1]["observed_at"]
    hour_angle = 2 * math.pi * window_end.hour / 24.0
    day_of_year = window_end.timetuple().tm_yday
    year_angle = 2 * math.pi * (day_of_year - 1) / 365.25

    return {
        "wind_gust_max_kmh": _max_or_nan(gusts),
        "wind_gust_mean_kmh": _mean_or_nan(gusts),
        "wind_gust_trend_kmh": _trend(gusts),
        "wind_speed_max_kmh": _max_or_nan(winds),
        "wind_speed_trend_kmh": _trend(winds),
        "precip_3h_max_mm": _max_or_nan([item.precip_3h_mm for item in indicators]),
        "precip_12h_sum_mm": float(sum(precips)) if precips else math.nan,
        "pressure_min_hpa": _min_or_nan(pressures),
        "pressure_drop_6h_max_hpa": _max_or_nan([item.pressure_drop_6h_hpa for item in indicators]),
        "pressure_trend_6h_hpa": (
            indicators[-1].pressure_drop_6h_hpa
            if indicators[-1].pressure_drop_6h_hpa is not None
            else math.nan
        ),
        "temp_max_c": _max_or_nan(temps),
        "temp_trend_c": _trend(temps),
        "visibility_min_m": _min_or_nan(visibilities),
        "visibility_mean_m": _mean_or_nan(visibilities),
        "weather_code_max": float(max(defined_codes)) if defined_codes else math.nan,
        "convective_hours": (
            float(sum(1 for code in defined_codes if code >= 80))
            if defined_codes
            else math.nan
        ),
        "hour_sin": math.sin(hour_angle),
        "hour_cos": math.cos(hour_angle),
        "day_of_year_sin": math.sin(year_angle),
        "day_of_year_cos": math.cos(year_angle),
    }


def features_to_vector(features: Mapping[str, float]) -> list[float]:
    return [float(features[name]) for name in FEATURE_NAMES]


def compute_feature_vector(rows: Sequence[Any]) -> list[float]:
    """Grid, trim, and vectorize raw rows into the model's feature order."""

    grid = to_hourly_grid(rows)
    return features_to_vector(compute_features(grid))


def build_site_windows(
    rows: Sequence[Any],
    *,
    thresholds: Mapping[str, Any] | None = None,
    stride_hours: int = SAMPLE_STRIDE_HOURS,
) -> list[TrainingWindow]:
    """Build labeled windows for one site's hourly history.

    Each window ends at hour index ``i`` (from index 17 onward, every
    ``stride_hours``), with features from rows i-17..i and label = max rubric
    class over rows i+1..i+12. Windows without a full 12-hour future are dropped.
    """

    if stride_hours < 1:
        raise ValueError("stride_hours must be at least 1")
    grid = to_hourly_grid(rows)
    if not grid:
        return []
    classes, scores = score_hourly_series(grid, thresholds)

    windows: list[TrainingWindow] = []
    first_end = FEATURE_ROWS - 1
    stop = len(grid) - LABEL_HORIZON_HOURS
    for end_index in range(first_end, stop, stride_hours):
        slice_rows = grid[end_index - FEATURE_ROWS + 1 : end_index + 1]
        features = compute_features(slice_rows)
        future_classes = classes[end_index + 1 : end_index + 1 + LABEL_HORIZON_HOURS]
        trailing_classes = classes[end_index - WINDOW_HOURS + 1 : end_index + 1]
        trailing_scores = scores[end_index - WINDOW_HOURS + 1 : end_index + 1]
        windows.append(
            TrainingWindow(
                window_end=grid[end_index]["observed_at"],
                features=tuple(features_to_vector(features)),
                label=int(max(future_classes)),
                baseline_class=int(max(trailing_classes)),
                baseline_score=float(max(trailing_scores)),
            )
        )
    return windows
