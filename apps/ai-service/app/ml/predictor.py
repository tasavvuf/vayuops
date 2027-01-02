"""Load the exported risk model once and score a trailing weather window.

``RiskPredictor.predict`` is the single inference path used by ``POST /ml/predict``
and the CLI. Inference runs on the NumPy export of the MLP with no torch import;
the input gradient used for feature contributions is computed analytically.
"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any

import numpy as np

from app.ml.artifacts import (
    DecisionThresholds,
    FeatureScaler,
    load_scaler,
)
from app.ml.baseline import baseline_from_rows
from app.ml.features import (
    FEATURE_NAMES,
    FEATURE_ROWS,
    WINDOW_HOURS,
    compute_features,
    features_to_vector,
    normalize_rows,
    to_hourly_grid,
)
from app.ml.numpy_model import NumpyRiskMLP

TOP_FEATURES = 5
MODEL_ARTIFACT_NAME = "model.json"
SCALER_ARTIFACT_NAME = "scaler.json"


class RiskPredictor:
    """Inference wrapper around the saved NumPy MLP, scaler, and rule baseline."""

    def __init__(
        self,
        model: NumpyRiskMLP,
        scaler: FeatureScaler,
        *,
        model_version: str,
        decision_thresholds: DecisionThresholds | None = None,
    ) -> None:
        if tuple(scaler.feature_names) != FEATURE_NAMES:
            raise ValueError("scaler feature_names do not match the model feature order")
        if tuple(model.feature_names) and tuple(model.feature_names) != FEATURE_NAMES:
            raise ValueError("model feature_names do not match the expected feature order")
        if model.input_dim != len(FEATURE_NAMES):
            raise ValueError("model input_dim does not match the feature count")
        self.model = model
        self.scaler = scaler
        self.model_version = model_version
        # None keeps plain argmax behavior for artifacts trained without thresholds.
        self.decision_thresholds = decision_thresholds

    @classmethod
    def from_artifacts(cls, model_dir: Path | str) -> RiskPredictor:
        directory = Path(model_dir)
        model_path = directory / MODEL_ARTIFACT_NAME
        scaler_path = directory / SCALER_ARTIFACT_NAME
        for path in (model_path, scaler_path):
            if not path.is_file():
                raise FileNotFoundError(f"risk model artifact is missing: {path}")
        artifact = json.loads(model_path.read_text(encoding="utf-8"))
        model = NumpyRiskMLP.from_dict(artifact)
        scaler = load_scaler(scaler_path)
        artifact_features = tuple(str(name) for name in artifact.get("feature_names", []))
        if artifact_features != scaler.feature_names:
            raise ValueError("model.json feature_names and scaler.json do not match")
        metadata = artifact.get("metadata") or {}
        raw_thresholds = metadata.get("decision_thresholds") if isinstance(metadata, dict) else None
        thresholds = (
            DecisionThresholds.from_dict(raw_thresholds)
            if isinstance(raw_thresholds, dict)
            else None
        )
        return cls(
            model,
            scaler,
            model_version=model.model_version,
            decision_thresholds=thresholds,
        )

    @staticmethod
    def artifacts_exist(model_dir: Path | str) -> bool:
        directory = Path(model_dir)
        return (directory / MODEL_ARTIFACT_NAME).is_file() and (
            directory / SCALER_ARTIFACT_NAME
        ).is_file()

    def predict(
        self,
        rows: Sequence[Any],
        *,
        thresholds: Mapping[str, Any] | None = None,
        top_k: int = TOP_FEATURES,
    ) -> dict[str, Any]:
        """Score the trailing window ending at the newest row in ``rows``.

        At least 12 hourly rows are required; extra rows before that are ignored
        once the trailing 18-hour slice is taken. Non-finite features fall back to
        the training medians recorded in ``scaler.json``.
        """

        if top_k < 1:
            raise ValueError("top_k must be at least 1")
        normalized = normalize_rows(rows)
        if not normalized:
            raise ValueError("no weather rows supplied")

        latest = normalized[-1]["observed_at"]
        recent_cutoff = latest - timedelta(hours=FEATURE_ROWS - 1)
        recent_rows = [row for row in normalized if row["observed_at"] >= recent_cutoff]
        grid = to_hourly_grid(recent_rows)
        if len(grid) < WINDOW_HOURS:
            raise ValueError(
                f"at least {WINDOW_HOURS} hourly rows are required, got {len(grid)}"
            )

        features = compute_features(grid)
        raw_vector = features_to_vector(features)
        scaled = self.scaler.transform(np.asarray([raw_vector], dtype=np.float32))
        probabilities, gradient = self.model.predict_with_input_gradient(scaled[0])
        probability_list = [float(value) for value in probabilities]
        risk_score = probability_list[1] + probability_list[2]
        if self.decision_thresholds is not None:
            risk_class = self.decision_thresholds.classify(probability_list)
        else:
            risk_class = int(np.argmax(probabilities))
        confidence = probability_list[risk_class]
        contributions = gradient * scaled[0]
        imputed_values = self.scaler.impute_row(raw_vector)

        order = sorted(
            range(len(FEATURE_NAMES)),
            key=lambda index: (-abs(float(contributions[index])), FEATURE_NAMES[index]),
        )[:top_k]
        top_features = [
            {
                "feature": FEATURE_NAMES[index],
                "value": float(imputed_values[index]),
                "contribution": round(float(contributions[index]), 6),
                "direction": (
                    "increases_risk" if float(contributions[index]) > 0 else "decreases_risk"
                ),
            }
            for index in order
        ]

        baseline = baseline_from_rows(grid, thresholds, already_grid=True)
        sanitized_features: dict[str, float | None] = {}
        for index, name in enumerate(FEATURE_NAMES):
            value = float(raw_vector[index])
            sanitized_features[name] = value if math.isfinite(value) else None

        return {
            "pytorch_score": float(risk_score),
            "risk_class": risk_class,
            "confidence": confidence,
            "probabilities": probability_list,
            "rule_baseline_score": float(baseline["rule_baseline_score"]),
            "rule_baseline_class": int(baseline["rule_baseline_class"]),
            "top_contributing_features": top_features,
            "features": sanitized_features,
            "window_end": grid[-1]["observed_at"],
            "model_version": self.model_version,
        }
