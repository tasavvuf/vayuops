"""Torch-only model tests; skipped when the optional ``train`` extra is absent."""

from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from app.ml.artifacts import (  # noqa: E402
    FeatureScaler,
    fit_feature_scaler,
)
from app.ml.features import FEATURE_NAMES  # noqa: E402
from app.ml.model import (  # noqa: E402
    RiskMLP,
    export_checkpoint_json,
    load_checkpoint,
    save_checkpoint,
)
from app.ml.numpy_model import load_numpy_model  # noqa: E402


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


def test_export_checkpoint_json_matches_torch_probabilities(tmp_path: Path) -> None:
    rng = np.random.default_rng(13)
    scaler = fit_feature_scaler(rng.normal(size=(40, len(FEATURE_NAMES))), FEATURE_NAMES)
    torch.manual_seed(14)
    model = RiskMLP(len(FEATURE_NAMES), hidden_dims=(12, 6), dropout=0.2).eval()
    checkpoint = tmp_path / "model.pt"
    output = tmp_path / "model.json"
    save_checkpoint(
        checkpoint,
        model=model,
        scaler=scaler,
        model_version="export_test",
        metadata={"note": "parity"},
    )
    artifact = export_checkpoint_json(checkpoint, output)
    assert artifact["model_version"] == "export_test"
    assert artifact["hidden_dims"] == [12, 6]
    assert len(artifact["layers"]) == 2
    parsed = load_numpy_model(output)
    sample = rng.normal(size=(32, len(FEATURE_NAMES)))
    with torch.no_grad():
        expected = torch.softmax(
            model(torch.tensor(sample, dtype=torch.float32)), dim=-1
        ).numpy()
    actual = np.asarray([parsed.predict_proba(row) for row in sample])
    assert float(np.max(np.abs(expected - actual))) < 1e-5


def test_export_checkpoint_json_matches_torch_input_gradient(tmp_path: Path) -> None:
    rng = np.random.default_rng(23)
    scaler = fit_feature_scaler(rng.normal(size=(40, len(FEATURE_NAMES))), FEATURE_NAMES)
    torch.manual_seed(24)
    model = RiskMLP(len(FEATURE_NAMES), hidden_dims=(12, 6), dropout=0.0).eval()
    checkpoint = tmp_path / "model.pt"
    output = tmp_path / "model.json"
    save_checkpoint(checkpoint, model=model, scaler=scaler, model_version="grad_test")
    export_checkpoint_json(checkpoint, output)
    parsed = load_numpy_model(output)

    sample = rng.normal(size=(8, len(FEATURE_NAMES)))
    for row in sample:
        _probabilities, gradient = parsed.predict_with_input_gradient(row)
        tensor = torch.tensor(row[None], dtype=torch.float32, requires_grad=True)
        probabilities = torch.softmax(model(tensor)[0], dim=-1)
        (expected,) = torch.autograd.grad(probabilities[1] + probabilities[2], tensor)
        assert float(np.max(np.abs(gradient - expected[0].numpy()))) < 1e-5
