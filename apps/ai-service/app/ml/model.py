"""Compact CPU MLP and checkpoint helpers for training and export only.

The runtime predictor loads the NumPy JSON artifact produced by
``export_checkpoint_json`` (see ``app.ml.numpy_model``), so this module and
torch are optional in production. Tests and ``experiments/`` import it through
the ``train`` extra.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import torch
from torch import nn

from app.ml.artifacts import (
    NUM_CLASSES,
    DecisionThresholds,
    FeatureScaler,
    fit_feature_scaler,
    load_scaler,
    save_scaler,
)

__all__ = [
    "DEFAULT_DROPOUT",
    "DEFAULT_HIDDEN_DIMS",
    "MODEL_VERSION",
    "NUM_CLASSES",
    "DecisionThresholds",
    "FeatureScaler",
    "RiskMLP",
    "export_checkpoint_json",
    "fit_feature_scaler",
    "load_checkpoint",
    "load_scaler",
    "save_checkpoint",
    "save_scaler",
]

MODEL_VERSION = "risk_mlp_v1"
DEFAULT_HIDDEN_DIMS: tuple[int, ...] = (64, 32)
DEFAULT_DROPOUT = 0.1
NORM_EPS = 1e-5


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


def _matrix(tensor: torch.Tensor) -> list[list[float]]:
    return [[float(value) for value in row] for row in tensor.detach().cpu().tolist()]


def _vector(tensor: torch.Tensor) -> list[float]:
    return [float(value) for value in tensor.detach().cpu().tolist()]


def export_checkpoint_json(
    checkpoint_path: Path,
    output_path: Path,
    *,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Convert a torch ``model.pt`` checkpoint into the runtime NumPy JSON artifact.

    The MLP is a fixed sequence of Linear -> LayerNorm -> GELU blocks plus a
    Linear output head, so the state dict maps directly to JSON lists. Dropout
    is inactive at inference and is not exported.
    """

    payload = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    state: dict[str, torch.Tensor] = payload["state_dict"]
    hidden_dims = [int(width) for width in payload["hidden_dims"]]
    layers: list[dict[str, Any]] = []
    for index in range(len(hidden_dims)):
        linear_index = index * 4
        norm_index = linear_index + 1
        layers.append(
            {
                "linear": {
                    "weight": _matrix(state[f"net.{linear_index}.weight"]),
                    "bias": _vector(state[f"net.{linear_index}.bias"]),
                },
                "layernorm": {
                    "weight": _vector(state[f"net.{norm_index}.weight"]),
                    "bias": _vector(state[f"net.{norm_index}.bias"]),
                    "eps": NORM_EPS,
                },
            }
        )
    output_index = len(hidden_dims) * 4
    artifact: dict[str, Any] = {
        "format_version": 1,
        "model_class": "RiskMLP",
        "model_version": str(payload.get("model_version", MODEL_VERSION)),
        "input_dim": int(payload["input_dim"]),
        "hidden_dims": hidden_dims,
        "num_classes": int(payload["num_classes"]),
        "dropout": float(payload.get("dropout", DEFAULT_DROPOUT)),
        "feature_names": [str(name) for name in payload.get("feature_names", [])],
        "scaler": payload.get("scaler", {}),
        "metadata": payload.get("metadata", {}) if metadata is None else metadata,
        "layers": layers,
        "output": {
            "weight": _matrix(state[f"net.{output_index}.weight"]),
            "bias": _vector(state[f"net.{output_index}.bias"]),
        },
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(artifact, separators=(",", ":"), allow_nan=False) + "\n",
        encoding="utf-8",
    )
    return artifact
