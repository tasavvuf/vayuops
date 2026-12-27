import math
from datetime import UTC, datetime, timedelta

import pytest

from app.ml.features import (
    CONTEXT_HOURS,
    FEATURE_NAMES,
    FEATURE_ROWS,
    LABEL_HORIZON_HOURS,
    N_FEATURES,
    SAMPLE_STRIDE_HOURS,
    WINDOW_HOURS,
    build_site_windows,
    compute_feature_vector,
    compute_features,
    features_to_vector,
    normalize_rows,
    to_hourly_grid,
)

START = datetime(2022, 6, 15, 0, 0, tzinfo=UTC)


def _series(count: int) -> list[dict]:
    rows = []
    for index in range(count):
        rows.append(
            {
                "observed_at": START + timedelta(hours=index),
                "temp_c": 30.0,
                "wind_kmh": 5.0 + 0.5 * index,
                "wind_gust_kmh": 10.0 + index,
                "precip_mm": 0.0,
                "pressure_hpa": 1010.0,
                "visibility_m": 10000.0,
                "weather_code": 1,
            }
        )
    return rows


def test_constants_match_training_layout() -> None:
    assert WINDOW_HOURS == 12
    assert CONTEXT_HOURS == 6
    assert FEATURE_ROWS == 18
    assert LABEL_HORIZON_HOURS == 12
    assert SAMPLE_STRIDE_HOURS == 3
    assert N_FEATURES == len(FEATURE_NAMES) == 20
    assert len(set(FEATURE_NAMES)) == N_FEATURES


def test_normalize_rows_sorts_dedupes_and_snaps_to_hour() -> None:
    rows = [
        {"observed_at": "2022-06-15T02:20:00Z", "wind_gust_kmh": "30", "temp_c": None},
        {"observed_at": "2022-06-15T00:00:00+00:00", "wind_gust_kmh": 10.0, "temp_c": 25.0},
        {"observed_at": "2022-06-15T01:00:00", "wind_gust_kmh": 20.0, "temp_c": 26.0},
        {"observed_at": "2022-06-15T00:45:00Z", "wind_gust_kmh": 15.0, "temp_c": 24.5},
    ]
    normalized = normalize_rows(rows)
    assert [row["observed_at"] for row in normalized] == [
        datetime(2022, 6, 15, 0, 0, tzinfo=UTC),
        datetime(2022, 6, 15, 1, 0, tzinfo=UTC),
        datetime(2022, 6, 15, 2, 0, tzinfo=UTC),
    ]
    # Two rows snapped to hour 0; the last one wins.
    assert normalized[0]["wind_gust_kmh"] == 15.0
    assert normalized[0]["temp_c"] == 24.5
    assert normalized[1]["weather_code"] is None
    assert normalized[2]["wind_gust_kmh"] == 30.0
    assert normalized[2]["temp_c"] is None


def test_normalize_rows_rejects_missing_timestamp() -> None:
    with pytest.raises(ValueError, match="observed_at"):
        normalize_rows([{"wind_gust_kmh": 10.0}])
    with pytest.raises(ValueError, match="unsupported"):
        normalize_rows([42])


def test_to_hourly_grid_fills_gaps_with_none_rows() -> None:
    rows = _series(2)
    rows[1]["observed_at"] = START + timedelta(hours=4)
    grid = to_hourly_grid(rows)
    assert len(grid) == 5
    assert grid[2]["observed_at"] == START + timedelta(hours=2)
    assert grid[2]["wind_gust_kmh"] is None
    assert grid[2]["pressure_hpa"] is None
    assert grid[4]["wind_gust_kmh"] == 11.0
    assert to_hourly_grid([]) == []


def test_compute_features_matches_hand_calculation() -> None:
    rows = _series(18)
    for index, row in enumerate(rows):
        row["temp_c"] = 30.0 + 0.5 * index
        row["pressure_hpa"] = 1010.0 - index
    rows[16]["precip_mm"] = 10.0
    rows[17]["precip_mm"] = 15.0
    rows[17]["visibility_m"] = 500.0
    for index in (15, 16, 17):
        rows[index]["weather_code"] = 95

    features = compute_features(rows)

    assert list(features) == list(FEATURE_NAMES)
    assert features["wind_gust_max_kmh"] == 27.0
    assert features["wind_gust_mean_kmh"] == 21.5
    assert features["wind_gust_trend_kmh"] == 9.0
    assert features["wind_speed_max_kmh"] == 13.5
    assert features["wind_speed_trend_kmh"] == 4.5
    assert features["precip_3h_max_mm"] == 25.0
    assert features["precip_12h_sum_mm"] == 25.0
    assert features["pressure_min_hpa"] == 993.0
    assert features["pressure_drop_6h_max_hpa"] == 6.0
    assert features["pressure_trend_6h_hpa"] == 6.0
    assert features["temp_max_c"] == 38.5
    assert features["temp_trend_c"] == 4.5
    assert features["visibility_min_m"] == 500.0
    assert math.isclose(features["visibility_mean_m"], (11 * 10000.0 + 500.0) / 12)
    assert features["weather_code_max"] == 95.0
    assert features["convective_hours"] == 3.0
    angle = 2 * math.pi * 17 / 24
    assert math.isclose(features["hour_sin"], math.sin(angle))
    assert math.isclose(features["hour_cos"], math.cos(angle))
    day_angle = 2 * math.pi * (166 - 1) / 365.25
    assert math.isclose(features["day_of_year_sin"], math.sin(day_angle))
    assert math.isclose(features["day_of_year_cos"], math.cos(day_angle))


def test_compute_features_uses_only_last_18_rows_and_needs_12() -> None:
    rows = _series(24)
    full = compute_features(rows)
    trimmed = compute_features(rows[-18:])
    assert full == trimmed

    with pytest.raises(ValueError, match="at least 12"):
        compute_features(rows[:11])


def test_features_to_vector_follows_feature_order() -> None:
    features = {name: float(index) for index, name in enumerate(FEATURE_NAMES)}
    vector = features_to_vector(features)
    assert vector == [float(index) for index in range(N_FEATURES)]


def test_compute_feature_vector_accepts_raw_unsorted_rows() -> None:
    rows = _series(18)
    reversed_rows = list(reversed(rows))
    assert compute_feature_vector(reversed_rows) == compute_feature_vector(rows)


def test_all_missing_window_yields_nan_features_except_calendar() -> None:
    rows = [{"observed_at": START + timedelta(hours=index)} for index in range(12)]
    features = compute_features(rows)
    for name in FEATURE_NAMES:
        if name in {"hour_sin", "hour_cos", "day_of_year_sin", "day_of_year_cos"}:
            assert math.isfinite(features[name])
        else:
            assert math.isnan(features[name]), name


def test_build_site_windows_labels_come_strictly_from_the_future() -> None:
    rows = _series(48)
    baseline_windows = build_site_windows(rows)
    # end indices 17, 20, ..., 35 -> 7 windows for 48 rows.
    assert [window.window_end for window in baseline_windows] == [
        START + timedelta(hours=index) for index in (17, 20, 23, 26, 29, 32, 35)
    ]
    assert [window.label for window in baseline_windows] == [0] * 7

    mutated = _series(48)
    mutated[18]["wind_gust_kmh"] = 200.0  # first future hour of the window ending at 17
    windows = build_site_windows(mutated)
    first_before = baseline_windows[0]
    first_after = windows[0]
    assert first_after.features == first_before.features
    assert first_after.label == 2

    # Mutating the window itself changes features but not that window's label.
    mutated_in_window = _series(48)
    mutated_in_window[17]["wind_gust_kmh"] = 80.0
    windows = build_site_windows(mutated_in_window)
    assert windows[0].features != baseline_windows[0].features
    assert windows[0].label == 0
    # ...but the same storm hour is inside the trailing window of the next sample,
    # so the rule baseline sees it there.
    assert windows[1].baseline_class == 1
    assert windows[1].baseline_score >= 0.25


def test_build_site_windows_handles_short_and_threshold_overrides() -> None:
    assert build_site_windows(_series(12)) == []
    rows = _series(40)
    rows[30]["wind_gust_kmh"] = 95.0
    default_windows = build_site_windows(rows)
    strict_windows = build_site_windows(rows, thresholds={"wind_gust_severe_kmh": 200.0})
    assert any(window.label == 2 for window in default_windows)
    assert all(window.label <= 1 for window in strict_windows)
