"""Load the trained risk model once and score a trailing weather window.

``RiskPredictor.predict`` is the single inference path used by ``POST /ml/predict``
and the CLI. The model runs on CPU in eval mode with gradients disabled for the
forward pass; one small gradient-input pass is done afterwards to rank which
features pushed the score up or down.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any

import numpy as np
import torch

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
from app.ml.model import (
    DecisionThresholds,
    FeatureScaler,
    RiskMLP,
    load_checkpoint,
    load_scaler,
)

TOP_FEATURES = 5


class RiskPredictor:
    """Inference wrapper around the saved MLP, scaler, and rule baseline."""

    def __init__(
        self,
        model: RiskMLP,
        scaler: FeatureScaler,
        *,
        model_version: str,
        decision_thresholds: DecisionThresholds | None = None,
    ) -> None:
        if tuple(scaler.feature_names) != FEATURE_NAMES:
            raise ValueError("scaler feature_names do not match the model feature order")
        if model.input_dim != len(FEATURE_NAMES):
            raise ValueError("model input_dim does not match the feature count")
        self.model = model.eval()
        self.scaler = scaler
        self.model_version = model_version
        # None keeps plain argmax behavior for artifacts trained without thresholds.
        self.decision_thresholds = decision_thresholds

    @classmethod
    def from_artifacts(cls, model_dir: Path | str) -> RiskPredictor:
        directory = Path(model_dir)
        model_path = directory / "model.pt"
        scaler_path = directory / "scaler.json"
        for path in (model_path, scaler_path):
            if not path.is_file():
                raise FileNotFoundError(f"risk model artifact is missing: {path}")
        model, payload = load_checkpoint(model_path)
        scaler = load_scaler(scaler_path)
        checkpoint_features = tuple(str(name) for name in payload.get("feature_names", []))
        if checkpoint_features != scaler.feature_names:
            raise ValueError("checkpoint feature_names and scaler.json do not match")
        metadata = payload.get("metadata") or {}
        raw_thresholds = metadata.get("decision_thresholds") if isinstance(metadata, dict) else None
        thresholds = (
            DecisionThresholds.from_dict(raw_thresholds)
            if isinstance(raw_thresholds, dict)
            else None
        )
        return cls(
            model,
            scaler,
            model_version=str(payload.get("model_version", "unknown")),
            decision_thresholds=thresholds,
        )

    @staticmethod
    def artifacts_exist(model_dir: Path | str) -> bool:
        directory = Path(model_dir)
        return (directory / "model.pt").is_file() and (directory / "scaler.json").is_file()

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
        inputs = torch.from_numpy(scaled).clone().requires_grad_(True)

        self.model.eval()
        logits = self.model(inputs)
        probabilities = torch.softmax(logits, dim=-1)[0]
        risk_score = probabilities[1] + probabilities[2]
        probability_list = [float(value) for value in probabilities.tolist()]
        if self.decision_thresholds is not None:
            risk_class = self.decision_thresholds.classify(probability_list)
        else:
            risk_class = int(torch.argmax(probabilities).item())
        confidence = probability_list[risk_class]

        (gradient,) = torch.autograd.grad(risk_score, inputs)
        contributions = (gradient[0] * inputs.detach()[0]).detach().cpu().numpy()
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
            "pytorch_score": float(risk_score.item()),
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
