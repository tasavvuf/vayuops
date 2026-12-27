"""Compact CPU MLP and artifact helpers for the disruption risk classifier.

The network is small on purpose: 20 engineered features, two hidden layers, three
classes (nominal / watch / severe). It trains in seconds on the laptop CPU and the
checkpoint stays well under a megabyte, so it can live in git.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
from torch import nn

MODEL_VERSION = "risk_mlp_v1"
DEFAULT_HIDDEN_DIMS: tuple[int, ...] = (64, 32)
DEFAULT_DROPOUT = 0.1
NUM_CLASSES = 3


class RiskMLP(nn.Module):
    """Feed-forward classifier with LayerNorm and GELU blocks."""

    def __init__(
        self,
        input_dim: int,
        hidden_dims: Sequence[int] = DEFAULT_HIDDEN_DIMS,
        num_classes: int = NUM_CLASSES,
        dropout: float = DEFAULT_DROPOUT,
    ) -> None:
        super().__init__()
        if input_dim < 1:
            raise ValueError("input_dim must be at least 1")
        if num_classes < 2:
            raise ValueError("num_classes must be at least 2")
        self.input_dim = int(input_dim)
        self.hidden_dims = tuple(int(width) for width in hidden_dims)
        self.num_classes = int(num_classes)
        self.dropout = float(dropout)

        layers: list[nn.Module] = []
        previous = self.input_dim
        for width in self.hidden_dims:
            layers.extend(
                [
                    nn.Linear(previous, width),
                    nn.LayerNorm(width),
                    nn.GELU(),
                    nn.Dropout(self.dropout),
                ]
            )
            previous = width
        layers.append(nn.Linear(previous, self.num_classes))
        self.net = nn.Sequential(*layers)

    def forward(self, features: torch.Tensor) -> torch.Tensor:
        return self.net(features)


@dataclass(frozen=True)
class DecisionThresholds:
    """Probability thresholds that turn class probabilities into a risk class.

    Tuned on the validation split to maximize macro F1 after class-weighted
    training. Severe wins when ``P(severe) >= severe``; watch applies when
    ``P(watch) + P(severe) >= watch``; otherwise the class is nominal.
    """

    watch: float
    severe: float

    def __post_init__(self) -> None:
        for name, value in (("watch", self.watch), ("severe", self.severe)):
            if not np.isfinite(value) or not 0.0 <= value <= 1.0:
                raise ValueError(f"{name} threshold must be in [0, 1]")

    def classify(self, probabilities: Sequence[float]) -> int:
        if len(probabilities) != NUM_CLASSES:
            raise ValueError(f"expected {NUM_CLASSES} class probabilities")
        if float(probabilities[2]) >= self.severe:
            return 2
        if float(probabilities[1]) + float(probabilities[2]) >= self.watch:
            return 1
        return 0

    def to_dict(self) -> dict[str, float]:
        return {"watch": float(self.watch), "severe": float(self.severe)}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> DecisionThresholds:
        return cls(watch=float(data["watch"]), severe=float(data["severe"]))


@dataclass(frozen=True)
class FeatureScaler:
    """Imputation medians plus z-score statistics fitted on the training split."""

    feature_names: tuple[str, ...]
    mean: tuple[float, ...]
    scale: tuple[float, ...]
    medians: tuple[float, ...]

    def __post_init__(self) -> None:
        size = len(self.feature_names)
        if size == 0:
            raise ValueError("scaler needs at least one feature")
        if not (len(self.mean) == len(self.scale) == len(self.medians) == size):
            raise ValueError("scaler arrays must match feature_names length")
        if any(not np.isfinite(value) for value in self.mean):
            raise ValueError("scaler mean contains non-finite values")
        if any(not np.isfinite(value) or value <= 0 for value in self.scale):
            raise ValueError("scaler scale must be finite and positive")
        if any(not np.isfinite(value) for value in self.medians):
            raise ValueError("scaler medians must be finite")

    def transform(self, matrix: np.ndarray) -> np.ndarray:
        """Impute non-finite values with medians, then standardize. Returns float32."""

        array = np.asarray(matrix, dtype=np.float64)
        if array.ndim == 1:
            array = array[None, :]
        if array.ndim != 2 or array.shape[1] != len(self.feature_names):
            raise ValueError(
                f"expected matrix with {len(self.feature_names)} columns, got shape {array.shape}"
            )
        medians = np.asarray(self.medians, dtype=np.float64)
        imputed = np.where(np.isfinite(array), array, medians)
        mean = np.asarray(self.mean, dtype=np.float64)
        scale = np.asarray(self.scale, dtype=np.float64)
        return ((imputed - mean) / scale).astype(np.float32)

    def impute_row(self, values: Sequence[float]) -> tuple[float, ...]:
        """Replace non-finite feature values with training medians."""

        if len(values) != len(self.feature_names):
            raise ValueError("row length does not match feature_names")
        return tuple(
            float(value) if np.isfinite(value) else float(self.medians[index])
            for index, value in enumerate(values)
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "feature_names": list(self.feature_names),
            "mean": list(self.mean),
            "scale": list(self.scale),
            "medians": list(self.medians),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> FeatureScaler:
        return cls(
            feature_names=tuple(str(name) for name in data["feature_names"]),
            mean=tuple(float(value) for value in data["mean"]),
            scale=tuple(float(value) for value in data["scale"]),
            medians=tuple(float(value) for value in data["medians"]),
        )


def fit_feature_scaler(matrix: np.ndarray, feature_names: Sequence[str]) -> FeatureScaler:
    """Fit medians, means, and standard deviations on a training-only matrix."""

    array = np.asarray(matrix, dtype=np.float64)
    if array.ndim != 2 or array.shape[0] == 0:
        raise ValueError("training matrix must be a non-empty 2D array")
    if array.shape[1] != len(feature_names):
        raise ValueError("matrix columns do not match feature_names")

    medians: list[float] = []
    for column in range(array.shape[1]):
        values = array[:, column]
        finite = values[np.isfinite(values)]
        medians.append(float(np.median(finite)) if finite.size else 0.0)
    median_array = np.asarray(medians, dtype=np.float64)
    imputed = np.where(np.isfinite(array), array, median_array)
    means = imputed.mean(axis=0)
    stds = imputed.std(axis=0)
    scales = np.where(stds > 1e-8, stds, 1.0)
    return FeatureScaler(
        feature_names=tuple(str(name) for name in feature_names),
        mean=tuple(float(value) for value in means),
        scale=tuple(float(value) for value in scales),
        medians=tuple(medians),
    )


def save_scaler(path: Path, scaler: FeatureScaler) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(scaler.to_dict(), indent=2) + "\n", encoding="utf-8")


def load_scaler(path: Path) -> FeatureScaler:
    return FeatureScaler.from_dict(json.loads(path.read_text(encoding="utf-8")))


def save_checkpoint(
    path: Path,
    *,
    model: RiskMLP,
    scaler: FeatureScaler,
    model_version: str = MODEL_VERSION,
    metadata: dict[str, Any] | None = None,
) -> None:
    """Write a self-contained checkpoint with weights, scaler, and metadata."""

    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "format_version": 1,
        "model_class": "RiskMLP",
        "model_version": model_version,
        "input_dim": model.input_dim,
        "hidden_dims": list(model.hidden_dims),
        "num_classes": model.num_classes,
        "dropout": model.dropout,
        "feature_names": list(scaler.feature_names),
        "scaler": scaler.to_dict(),
        "state_dict": model.state_dict(),
        "metadata": metadata or {},
    }
    torch.save(payload, path)


def load_checkpoint(path: Path) -> tuple[RiskMLP, dict[str, Any]]:
    """Rebuild the model from a checkpoint saved by ``save_checkpoint``.

    Uses ``weights_only=True`` so loading a checkpoint cannot execute arbitrary code.
    """

    payload = torch.load(path, map_location="cpu", weights_only=True)
    model = RiskMLP(
        input_dim=int(payload["input_dim"]),
        hidden_dims=tuple(int(width) for width in payload["hidden_dims"]),
        num_classes=int(payload["num_classes"]),
        dropout=float(payload["dropout"]),
    )
    model.load_state_dict(payload["state_dict"])
    model.eval()
    return model, dict(payload)
