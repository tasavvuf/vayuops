"""Torch-free fixture writer for predictor and API tests.

The runtime predictor only reads ``model.json`` and ``scaler.json``. Building
test artifacts directly from NumPy keeps those tests runnable in the runtime
image where torch is not installed. Parity checks against ``model.pt`` live in
``test_model.py``/``test_predictor.py`` and skip when torch is absent.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np

from app.ml.artifacts import fit_feature_scaler, save_scaler
from app.ml.features import FEATURE_NAMES


def write_artifacts(
    directory: Path,
    *,
    seed: int = 5,
    hidden_dims: tuple[int, ...] = (12, 6),
    metadata: dict[str, Any] | None = None,
    model_version: str = "risk_mlp_test",
) -> Path:
    """Write a deterministic NumPy model.json and matching scaler.json."""

    rng = np.random.default_rng(seed)
    training = rng.normal(size=(64, len(FEATURE_NAMES)))
    scaler = fit_feature_scaler(training, FEATURE_NAMES)

    layers: list[dict[str, Any]] = []
    previous = len(FEATURE_NAMES)
    for width in hidden_dims:
        layers.append(
            {
                "linear": {
                    "weight": rng.normal(0.0, 0.2, size=(width, previous)).tolist(),
                    "bias": rng.normal(0.0, 0.1, size=width).tolist(),
                },
                "layernorm": {
                    "weight": rng.normal(1.0, 0.1, size=width).tolist(),
                    "bias": rng.normal(0.0, 0.1, size=width).tolist(),
                    "eps": 1e-5,
                },
            }
        )
        previous = width

    artifact = {
        "format_version": 1,
        "model_class": "RiskMLP",
        "model_version": model_version,
        "input_dim": len(FEATURE_NAMES),
        "hidden_dims": list(hidden_dims),
        "num_classes": 3,
        "dropout": 0.0,
        "feature_names": list(FEATURE_NAMES),
        "scaler": scaler.to_dict(),
        "metadata": metadata or {},
        "layers": layers,
        "output": {
            "weight": rng.normal(0.0, 0.2, size=(3, previous)).tolist(),
            "bias": rng.normal(0.0, 0.1, size=3).tolist(),
        },
    }
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "model.json").write_text(
        json.dumps(artifact, separators=(",", ":")) + "\n", encoding="utf-8"
    )
    save_scaler(directory / "scaler.json", scaler)
    return directory
