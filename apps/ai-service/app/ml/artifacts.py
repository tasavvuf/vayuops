"""Torch-free helpers shared by training code and the NumPy inference path.

Keeping the scaler and threshold logic here lets the runtime predictor import
``app.ml.model`` never, so production never imports torch.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

NUM_CLASSES = 3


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
