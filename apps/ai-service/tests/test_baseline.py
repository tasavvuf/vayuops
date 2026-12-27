from datetime import UTC, datetime, timedelta

import pytest

from app.ml.baseline import baseline_from_rows

START = datetime(2026, 1, 1, 0, 0, tzinfo=UTC)


def _calm(count: int) -> list[dict]:
    return [
        {
            "observed_at": START + timedelta(hours=index),
            "temp_c": 22.0,
            "wind_kmh": 12.0,
            "wind_gust_kmh": 25.0,
            "precip_mm": 0.0,
            "pressure_hpa": 1012.0,
            "visibility_m": 24000.0,
            "weather_code": 1,
        }
        for index in range(count)
    ]


def test_calm_window_scores_nominal_below_watch_intensity() -> None:
    result = baseline_from_rows(_calm(24))
    assert result["rule_baseline_class"] == 0
    assert 0.0 < result["rule_baseline_score"] < 0.25


def test_trailing_storm_raises_baseline_to_severe() -> None:
    rows = _calm(24)
    rows[-1]["wind_gust_kmh"] = 96.0
    result = baseline_from_rows(rows)
    assert result["rule_baseline_class"] == 2
    assert 0.5 <= result["rule_baseline_score"] <= 1.0


def test_baseline_only_uses_the_last_twelve_hours() -> None:
    rows = _calm(30)
    rows[10]["wind_gust_kmh"] = 150.0  # storm that ended 19 hours before the last row
    calm = baseline_from_rows(rows)
    assert calm["rule_baseline_class"] == 0

    rows[-12]["wind_gust_kmh"] = 150.0  # first hour inside the 12-hour window
    inside = baseline_from_rows(rows)
    assert inside["rule_baseline_class"] == 2
    assert inside["rule_baseline_score"] > 0.5


def test_baseline_uses_pre_window_context_for_pressure_drop() -> None:
    rows = _calm(18)
    # Pressure falls 12 hPa between hour 0 and hour 6 (severe drop), then stays flat.
    for index, row in enumerate(rows):
        row["pressure_hpa"] = 1012.0 if index < 6 else 1000.0
    without_context = baseline_from_rows(rows[-12:])
    # The 12-hour slice starts at hour 6 where pressure is already flat, so the
    # 12 hPa drop between hour 0 and hour 6 is invisible without the context rows.
    full = baseline_from_rows(rows)
    assert full["rule_baseline_class"] == 2
    assert without_context["rule_baseline_class"] == 0


def test_pressure_falling_within_window_triggers_watch() -> None:
    rows = _calm(18)
    for index, row in enumerate(rows):
        if index >= 11:
            row["pressure_hpa"] = 1012.0 - (index - 10) * 1.5  # 6h drop of 9 hPa
    result = baseline_from_rows(rows)
    assert result["rule_baseline_class"] == 1
    assert 0.25 <= result["rule_baseline_score"] < 0.5


def test_threshold_overrides_change_the_baseline() -> None:
    rows = _calm(24)
    rows[-1]["wind_gust_kmh"] = 70.0
    default = baseline_from_rows(rows)
    assert default["rule_baseline_class"] == 1
    strict = baseline_from_rows(rows, {"wind_gust_watch_kmh": 80.0})
    assert strict["rule_baseline_class"] == 0
    assert strict["rule_baseline_score"] < 0.25


def test_baseline_accepts_pydantic_like_rows_and_rejects_empty() -> None:
    class Row:
        def __init__(self, data: dict) -> None:
            self._data = data

        def model_dump(self) -> dict:
            return self._data

    rows = [Row(row) for row in _calm(14)]
    assert baseline_from_rows(rows)["rule_baseline_class"] == 0
    with pytest.raises(ValueError, match="empty"):
        baseline_from_rows([])
