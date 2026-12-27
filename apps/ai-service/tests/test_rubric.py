import math
from datetime import UTC, datetime, timedelta

import pytest

from app.ml.rubric import (
    DEFAULT_RISK_THRESHOLDS,
    HourIndicators,
    classify_indicators,
    hourly_indicators,
    resolve_thresholds,
    score_hourly_series,
)


def _rows(count: int = 8, **overrides) -> list[dict]:
    start = datetime(2026, 1, 1, tzinfo=UTC)
    base = {
        "observed_at": start,
        "temp_c": 25.0,
        "wind_kmh": 10.0,
        "wind_gust_kmh": 20.0,
        "precip_mm": 0.0,
        "pressure_hpa": 1010.0,
        "visibility_m": 24000.0,
    }
    rows = []
    for index in range(count):
        row = {**base, "observed_at": start + timedelta(hours=index)}
        if index == count - 1:
            row.update(overrides)
        rows.append(row)
    return rows


def test_resolve_thresholds_merges_overrides_and_rejects_bad_values() -> None:
    resolved = resolve_thresholds({"wind_gust_watch_kmh": 55})
    assert resolved["wind_gust_watch_kmh"] == 55
    assert resolved["wind_gust_severe_kmh"] == 90
    assert resolve_thresholds(None) == DEFAULT_RISK_THRESHOLDS

    with pytest.raises(ValueError, match="unknown risk threshold"):
        resolve_thresholds({"wind_gust_watch": 55})
    with pytest.raises(ValueError, match="must be lower"):
        resolve_thresholds({"wind_gust_watch_kmh": 95})
    with pytest.raises(ValueError, match="visibility_severe_m"):
        resolve_thresholds({"visibility_severe_m": 2500})
    with pytest.raises(ValueError, match="finite"):
        resolve_thresholds({"heat_watch_c": float("nan")})


def test_high_is_bad_thresholds_and_continuity() -> None:
    thresholds = resolve_thresholds(None)

    nominal = classify_indicators(
        HourIndicators(59.0, None, None, None, None, None), thresholds
    )
    at_watch = classify_indicators(
        HourIndicators(60.0, None, None, None, None, None), thresholds
    )
    above_watch = classify_indicators(
        HourIndicators(75.0, None, None, None, None, None), thresholds
    )
    at_severe = classify_indicators(
        HourIndicators(90.0, None, None, None, None, None), thresholds
    )
    extreme = classify_indicators(
        HourIndicators(180.0, None, None, None, None, None), thresholds
    )

    assert nominal[0] == 0
    assert 0.0 < nominal[1] < 0.25
    assert at_watch[0] == 1
    assert math.isclose(at_watch[1], 0.25)
    assert above_watch[0] == 1
    assert math.isclose(above_watch[1], 0.375)
    assert at_severe[0] == 2
    assert math.isclose(at_severe[1], 0.5)
    assert extreme == (2, 1.0)


def test_visibility_uses_lower_is_worse_direction() -> None:
    thresholds = resolve_thresholds(None)

    clear = classify_indicators(HourIndicators(None, None, None, None, None, 24000.0), thresholds)
    at_watch = classify_indicators(HourIndicators(None, None, None, None, None, 2000.0), thresholds)
    at_severe = classify_indicators(HourIndicators(None, None, None, None, None, 500.0), thresholds)
    whiteout = classify_indicators(HourIndicators(None, None, None, None, None, 0.0), thresholds)

    assert clear[0] == 0 and 0.0 < clear[1] < 0.25
    assert at_watch[0] == 1 and math.isclose(at_watch[1], 0.25)
    assert at_severe[0] == 2 and math.isclose(at_severe[1], 0.5)
    assert whiteout == (2, 1.0)


def test_hour_follows_worst_metric() -> None:
    thresholds = resolve_thresholds(None)
    indicators = HourIndicators(
        wind_gust_kmh=65.0,  # watch
        wind_kmh=42.0,  # watch
        precip_3h_mm=46.0,  # severe
        pressure_drop_6h_hpa=3.0,  # nominal
        temp_c=25.0,  # nominal
        visibility_m=1000.0,  # watch
    )
    rule_class, score = classify_indicators(indicators, thresholds)
    assert rule_class == 2
    assert 0.5 <= score <= 1.0

    empty = classify_indicators(HourIndicators(None, None, None, None, None, None), thresholds)
    assert empty == (0, 0.0)


def test_hourly_indicators_roll_precip_and_pressure_drop() -> None:
    rows = _rows(8)
    rows[0]["precip_mm"] = 5.0
    rows[1]["precip_mm"] = 7.0
    rows[2]["precip_mm"] = 8.0
    rows[6]["pressure_hpa"] = 1004.0
    rows[7]["pressure_hpa"] = 1001.0

    indicators = hourly_indicators(rows)
    assert indicators[0].precip_3h_mm is None
    assert indicators[1].precip_3h_mm is None
    assert indicators[2].precip_3h_mm == 20.0
    assert indicators[3].precip_3h_mm == 7.0 + 8.0
    assert all(item.pressure_drop_6h_hpa is None for item in indicators[:6])
    # Pressure at hour 0 and 6 (1010 -> 1004): drop of 6 hPa.
    assert indicators[6].pressure_drop_6h_hpa == 6.0
    # Hour 1 was 1010, hour 7 is 1001: drop of 9 hPa.
    assert indicators[7].pressure_drop_6h_hpa == 9.0


def test_missing_values_propagate_as_none() -> None:
    rows = _rows(8)
    rows[1]["pressure_hpa"] = None
    rows[7]["precip_mm"] = None
    indicators = hourly_indicators(rows)
    assert indicators[6].pressure_drop_6h_hpa == 0.0
    assert indicators[7].pressure_drop_6h_hpa is None
    assert indicators[7].precip_3h_mm is None


def test_score_hourly_series_flags_storm_and_calm_hours() -> None:
    rows = _rows(12)
    rows[11]["wind_gust_kmh"] = 95.0
    classes, scores = score_hourly_series(rows)
    assert len(classes) == 12
    assert classes[:11] == [0] * 11
    assert classes[11] == 2
    assert scores[11] >= 0.5
    assert all(score == 0.0 or score < 0.25 for score in scores[:11])


def test_pressure_drop_and_precip_trigger_watch_and_severe() -> None:
    rows = _rows(8)
    for index in range(6, 8):
        rows[index]["pressure_hpa"] = 1000.0  # 8h drop of 10 hPa from 1010 at hour 0/1
        rows[index]["precip_mm"] = 10.0
    classes, _ = score_hourly_series(rows)
    # Hour 7: pressure drop from hour 1 (1010) to hour 7 (1000) is 10 hPa -> watch.
    assert classes[7] == 1
    rows[7]["pressure_hpa"] = 997.0  # 13 hPa drop -> severe
    classes, _ = score_hourly_series(rows)
    assert classes[7] == 2
