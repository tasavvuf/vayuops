import math
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import pytest
from artifact_factory import write_artifacts

from app.ml.baseline import baseline_from_rows
from app.ml.features import FEATURE_NAMES
from app.ml.numpy_model import load_numpy_model
from app.ml.predictor import RiskPredictor

START = datetime(2026, 6, 1, 0, 0, tzinfo=UTC)


def _write_artifacts(
    directory: Path,
    *,
    seed: int = 7,
    metadata: dict | None = None,
) -> Path:
    return write_artifacts(
        directory,
        seed=seed,
        hidden_dims=(16, 8),
        metadata=metadata or {"note": "unit test artifacts"},
    )


def _rows(count: int = 24) -> list[dict]:
    rows = []
    for index in range(count):
        rows.append(
            {
                "observed_at": START + timedelta(hours=index),
                "temp_c": 27.0 + 0.1 * index,
                "wind_kmh": 18.0,
                "wind_gust_kmh": 35.0 + 0.5 * index,
                "precip_mm": 0.0,
                "pressure_hpa": 1010.0,
                "visibility_m": 24000.0,
                "weather_code": 2,
            }
        )
    return rows


def test_from_artifacts_requires_both_files(tmp_path: Path) -> None:
    assert not RiskPredictor.artifacts_exist(tmp_path)
    with pytest.raises(FileNotFoundError, match="model.json"):
        RiskPredictor.from_artifacts(tmp_path)

    _write_artifacts(tmp_path)
    assert RiskPredictor.artifacts_exist(tmp_path)
    (tmp_path / "scaler.json").unlink()
    with pytest.raises(FileNotFoundError, match="scaler.json"):
        RiskPredictor.from_artifacts(tmp_path)


def test_predict_returns_consistent_contract_and_is_deterministic(tmp_path: Path) -> None:
    artifacts = _write_artifacts(tmp_path)
    predictor = RiskPredictor.from_artifacts(artifacts)
    rows = _rows()
    rows[-1]["wind_gust_kmh"] = 70.0  # watch-level gust in the last hour

    result = predictor.predict(rows)
    again = predictor.predict(rows)
    reloaded = RiskPredictor.from_artifacts(artifacts).predict(rows)

    assert result == again == reloaded
    assert result["model_version"] == "risk_mlp_test"
    assert result["window_end"] == START + timedelta(hours=23)
    assert 0.0 <= result["pytorch_score"] <= 1.0
    assert result["risk_class"] in (0, 1, 2)
    probabilities = result["probabilities"]
    assert len(probabilities) == 3
    assert math.isclose(sum(probabilities), 1.0, rel_tol=1e-5)
    assert math.isclose(result["confidence"], max(probabilities), rel_tol=1e-6)
    assert math.isclose(result["pytorch_score"], probabilities[1] + probabilities[2], rel_tol=1e-6)
    assert result["risk_class"] == int(np.argmax(probabilities))
    assert result["confidence"] == probabilities[result["risk_class"]]

    expected_baseline = baseline_from_rows(rows)
    assert result["rule_baseline_score"] == expected_baseline["rule_baseline_score"]
    assert result["rule_baseline_class"] == expected_baseline["rule_baseline_class"] == 1

    assert set(result["features"]) == set(FEATURE_NAMES)
    assert result["features"]["wind_gust_max_kmh"] == 70.0

    top = result["top_contributing_features"]
    assert len(top) == 5
    magnitudes = [abs(item["contribution"]) for item in top]
    assert magnitudes == sorted(magnitudes, reverse=True)
    for item in top:
        assert item["feature"] in FEATURE_NAMES
        assert math.isfinite(item["value"])
        if item["contribution"] > 0:
            assert item["direction"] == "increases_risk"
        else:
            assert item["direction"] == "decreases_risk"


def test_predict_handles_missing_hours_and_missing_values(tmp_path: Path) -> None:
    predictor = RiskPredictor.from_artifacts(_write_artifacts(tmp_path))
    rows = _rows()
    # Remove three recent hours to create grid gaps, and blank weather codes.
    del rows[15:18]
    for row in rows[-12:]:
        row["weather_code"] = None
        row["visibility_m"] = None

    result = predictor.predict(rows)
    assert result["window_end"] == START + timedelta(hours=23)
    assert math.isfinite(result["pytorch_score"])
    assert result["features"]["weather_code_max"] is None
    assert result["features"]["visibility_min_m"] is None
    assert result["top_contributing_features"]
    assert all(math.isfinite(item["value"]) for item in result["top_contributing_features"])


def test_predict_rejects_short_windows_and_empty_input(tmp_path: Path) -> None:
    predictor = RiskPredictor.from_artifacts(_write_artifacts(tmp_path))
    with pytest.raises(ValueError, match="no weather rows"):
        predictor.predict([])
    with pytest.raises(ValueError, match="at least 12"):
        predictor.predict(_rows(5))
    with pytest.raises(ValueError, match="at least 12"):
        predictor.predict(_rows(11))


def test_predict_uses_decision_thresholds_from_checkpoint_metadata(tmp_path: Path) -> None:
    never = tmp_path / "never"
    always = tmp_path / "always"
    _write_artifacts(never, metadata={"decision_thresholds": {"watch": 1.0, "severe": 1.0}})
    _write_artifacts(always, metadata={"decision_thresholds": {"watch": 1.0, "severe": 0.0}})

    rows = _rows()
    result_never = RiskPredictor.from_artifacts(never).predict(rows)
    result_always = RiskPredictor.from_artifacts(always).predict(rows)
    assert result_never["risk_class"] == 0
    assert result_never["confidence"] == result_never["probabilities"][0]
    assert result_always["risk_class"] == 2
    assert result_always["confidence"] == result_always["probabilities"][2]
    assert result_never["probabilities"] == result_always["probabilities"]


def test_committed_artifacts_load_and_score_a_calm_window() -> None:
    from app.config import SERVICE_ROOT

    artifacts = SERVICE_ROOT / "artifacts"
    assert RiskPredictor.artifacts_exist(artifacts)
    predictor = RiskPredictor.from_artifacts(artifacts)
    result = predictor.predict(_rows())
    assert result["model_version"] == "risk_mlp_v1"
    assert result["window_end"] == START + timedelta(hours=23)
    assert 0.0 <= result["pytorch_score"] <= 1.0
    assert result["risk_class"] in (0, 1, 2)
    assert len(result["top_contributing_features"]) == 5
    assert math.isclose(sum(result["probabilities"]), 1.0, rel_tol=1e-5)


def test_numpy_export_matches_committed_torch_checkpoint() -> None:
    torch = pytest.importorskip("torch")
    from app.config import SERVICE_ROOT
    from app.ml.model import load_checkpoint

    artifacts = SERVICE_ROOT / "artifacts"
    model, _payload = load_checkpoint(artifacts / "model.pt")
    numpy_model = load_numpy_model(artifacts / "model.json")
    rng = np.random.default_rng(2027)
    inputs = rng.normal(size=(64, len(FEATURE_NAMES)))
    with torch.no_grad():
        expected = torch.softmax(
            model(torch.tensor(inputs, dtype=torch.float32)), dim=-1
        ).numpy()
    actual = np.asarray([numpy_model.predict_proba(row) for row in inputs])
    max_abs_diff = float(np.max(np.abs(expected - actual)))
    assert max_abs_diff < 1e-5


def test_predict_top_k_validation_and_custom_thresholds(tmp_path: Path) -> None:
    predictor = RiskPredictor.from_artifacts(_write_artifacts(tmp_path))
    rows = _rows()
    rows[-1]["wind_gust_kmh"] = 70.0
    with pytest.raises(ValueError, match="top_k"):
        predictor.predict(rows, top_k=0)

    result = predictor.predict(rows, thresholds={"wind_gust_watch_kmh": 80.0}, top_k=3)
    assert len(result["top_contributing_features"]) == 3
    assert result["rule_baseline_class"] == 0
    assert result["rule_baseline_score"] < 0.25
