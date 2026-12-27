import math
from pathlib import Path

import numpy as np
import pytest
import torch

from app.ml.features import FEATURE_NAMES
from app.ml.model import (
    DecisionThresholds,
    FeatureScaler,
    RiskMLP,
    fit_feature_scaler,
    load_checkpoint,
    load_scaler,
    save_checkpoint,
    save_scaler,
)


def test_fit_feature_scaler_uses_medians_for_missing_and_unit_scale_for_constants() -> None:
    matrix = np.array(
        [
            [1.0, 10.0, 5.0],
            [2.0, np.nan, 5.0],
            [3.0, 30.0, 5.0],
            [4.0, np.nan, 5.0],
        ]
    )
    scaler = fit_feature_scaler(matrix, ("a", "b", "c"))
    # Column b has finite values 10 and 30; both missing cells get the median 20.
    assert scaler.medians == (2.5, 20.0, 5.0)
    assert scaler.mean[0] == 2.5
    assert scaler.mean[1] == 20.0
    assert math.isclose(scaler.scale[1], float(np.std([10.0, 20.0, 30.0, 20.0])), rel_tol=1e-6)
    assert scaler.scale[2] == 1.0
    assert 0 < scaler.scale[0] < 2

    transformed = scaler.transform(matrix)
    assert transformed.dtype == np.float32
    assert np.all(np.isfinite(transformed))
    assert transformed.shape == (4, 3)
    assert math.isclose(float(transformed[0, 0]), -1.3416, rel_tol=1e-3)
    assert float(transformed[1, 1]) == 0.0  # imputed with the median
    assert scaler.impute_row([np.nan, 1.0, np.inf]) == (2.5, 1.0, 5.0)


def test_feature_scaler_validates_shape_and_round_trips_json(tmp_path: Path) -> None:
    scaler = FeatureScaler(
        feature_names=("a", "b"),
        mean=(0.0, 2.0),
        scale=(1.0, 4.0),
        medians=(0.0, 2.0),
    )
    with pytest.raises(ValueError, match="columns"):
        scaler.transform(np.zeros((2, 3)))
    with pytest.raises(ValueError, match="row length"):
        scaler.impute_row([1.0])
    with pytest.raises(ValueError, match="positive"):
        FeatureScaler(("a",), (0.0,), (0.0,), (0.0,))
    with pytest.raises(ValueError, match="finite"):
        FeatureScaler(("a",), (float("nan"),), (1.0,), (0.0,))

    path = tmp_path / "scaler.json"
    save_scaler(path, scaler)
    assert load_scaler(path) == scaler
    with pytest.raises(ValueError, match="non-empty"):
        fit_feature_scaler(np.zeros((0, 2)), ("a", "b"))


def test_decision_thresholds_classify_and_round_trip() -> None:
    thresholds = DecisionThresholds(watch=0.4, severe=0.6)
    assert thresholds.classify([0.7, 0.2, 0.1]) == 0  # P(watch+) = 0.3 < 0.4
    assert thresholds.classify([0.4, 0.5, 0.1]) == 1  # P(watch+) = 0.6 >= 0.4
    assert thresholds.classify([0.1, 0.5, 0.4]) == 1  # P(severe) = 0.4 < 0.6
    assert thresholds.classify([0.1, 0.3, 0.6]) == 2  # P(severe) = 0.6 >= 0.6
    assert DecisionThresholds.from_dict(thresholds.to_dict()) == thresholds

    with pytest.raises(ValueError, match="watch threshold"):
        DecisionThresholds(watch=1.2, severe=0.5)
    with pytest.raises(ValueError, match="severe threshold"):
        DecisionThresholds(watch=0.5, severe=float("nan"))
    with pytest.raises(ValueError, match="3 class probabilities"):
        thresholds.classify([0.2, 0.8])


def test_risk_mlp_output_shape_and_eval_determinism() -> None:
    torch.manual_seed(11)
    model = RiskMLP(len(FEATURE_NAMES), hidden_dims=(12, 6), num_classes=3, dropout=0.3)
    inputs = torch.randn(5, len(FEATURE_NAMES))

    model.eval()
    with torch.no_grad():
        first = model(inputs)
        second = model(inputs)
    assert first.shape == (5, 3)
    assert torch.equal(first, second)

    with pytest.raises(ValueError, match="input_dim"):
        RiskMLP(0)
    with pytest.raises(ValueError, match="num_classes"):
        RiskMLP(4, num_classes=1)


def test_checkpoint_round_trip_keeps_weights_scaler_and_metadata(tmp_path: Path) -> None:
    rng = np.random.default_rng(3)
    scaler = fit_feature_scaler(rng.normal(size=(20, len(FEATURE_NAMES))), FEATURE_NAMES)
    torch.manual_seed(4)
    model = RiskMLP(len(FEATURE_NAMES), hidden_dims=(10,), dropout=0.0).eval()
    path = tmp_path / "model.pt"
    save_checkpoint(
        path,
        model=model,
        scaler=scaler,
        model_version="test_v0",
        metadata={"trained_rows": 20, "notes": ["unit", "test"]},
    )

    restored, payload = load_checkpoint(path)
    assert payload["model_version"] == "test_v0"
    assert payload["hidden_dims"] == [10]
    assert payload["metadata"]["trained_rows"] == 20
    assert FeatureScaler.from_dict(payload["scaler"]) == scaler
    assert restored.input_dim == len(FEATURE_NAMES)
    assert restored.hidden_dims == (10,)

    sample = torch.randn(2, len(FEATURE_NAMES))
    with torch.no_grad():
        assert torch.allclose(model(sample), restored(sample))
