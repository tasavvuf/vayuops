"""Pure NumPy inference for the exported risk MLP.

The trained network is small (two hidden Linear -> LayerNorm -> GELU blocks
and a Linear head), so exporting weights to JSON keeps runtime inference free
of torch and drops the checkpoint load time to a few milliseconds.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

_SQRT_2 = math.sqrt(2.0)
_INV_SQRT_2PI = 1.0 / math.sqrt(2.0 * math.pi)
_ERF = np.vectorize(math.erf, otypes=[np.float64])


def _erf(values: np.ndarray) -> np.ndarray:
    return _ERF(values)


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - float(np.max(logits))
    exps = np.exp(shifted)
    return exps / float(np.sum(exps))


@dataclass(frozen=True)
class _Layer:
    weight: np.ndarray
    bias: np.ndarray
    norm_weight: np.ndarray
    norm_bias: np.ndarray
    norm_eps: float


@dataclass(frozen=True)
class _ForwardCache:
    layer: _Layer
    inputs: np.ndarray
    norm_inputs: np.ndarray
    mean: float
    variance: float
    inv_std: float
    normed: np.ndarray
    gelu_output: np.ndarray


class NumpyRiskMLP:
    """Torch-free equivalent of the exported ``RiskMLP`` classifier."""

    def __init__(
        self,
        layers: list[_Layer],
        output_weight: np.ndarray,
        output_bias: np.ndarray,
        *,
        input_dim: int,
        hidden_dims: tuple[int, ...],
        num_classes: int,
        model_version: str,
        feature_names: tuple[str, ...],
        metadata: dict[str, Any],
    ) -> None:
        if input_dim < 1:
            raise ValueError("input_dim must be at least 1")
        if num_classes < 2:
            raise ValueError("num_classes must be at least 2")
        if len(layers) != len(hidden_dims):
            raise ValueError("layer count does not match hidden_dims")
        previous = input_dim
        for index, (layer, width) in enumerate(zip(layers, hidden_dims, strict=True)):
            if layer.weight.shape != (width, previous):
                raise ValueError(f"layer {index} weight shape does not match dimensions")
            if layer.bias.shape != (width,):
                raise ValueError(f"layer {index} bias shape does not match width")
            if layer.norm_weight.shape != (width,) or layer.norm_bias.shape != (width,):
                raise ValueError(f"layer {index} layernorm shape does not match width")
            previous = width
        if output_weight.shape != (num_classes, previous):
            raise ValueError("output weight shape does not match dimensions")
        if output_bias.shape != (num_classes,):
            raise ValueError("output bias shape does not match num_classes")
        self.layers = layers
        self.output_weight = output_weight
        self.output_bias = output_bias
        self.input_dim = input_dim
        self.hidden_dims = hidden_dims
        self.num_classes = num_classes
        self.model_version = model_version
        self.feature_names = feature_names
        self.metadata = metadata

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NumpyRiskMLP:
        if int(data.get("format_version", 0)) != 1:
            raise ValueError("unsupported risk model artifact format_version")
        if data.get("model_class") != "RiskMLP":
            raise ValueError("unsupported risk model class")
        layers: list[_Layer] = []
        for item in data.get("layers", []):
            linear = item["linear"]
            norm = item["layernorm"]
            layers.append(
                _Layer(
                    weight=np.asarray(linear["weight"], dtype=np.float64),
                    bias=np.asarray(linear["bias"], dtype=np.float64),
                    norm_weight=np.asarray(norm["weight"], dtype=np.float64),
                    norm_bias=np.asarray(norm["bias"], dtype=np.float64),
                    norm_eps=float(norm.get("eps", 1e-5)),
                )
            )
        output = data["output"]
        return cls(
            layers,
            np.asarray(output["weight"], dtype=np.float64),
            np.asarray(output["bias"], dtype=np.float64),
            input_dim=int(data["input_dim"]),
            hidden_dims=tuple(int(width) for width in data["hidden_dims"]),
            num_classes=int(data["num_classes"]),
            model_version=str(data.get("model_version", "unknown")),
            feature_names=tuple(str(name) for name in data.get("feature_names", [])),
            metadata=dict(data.get("metadata") or {}),
        )

    def _validate_input(self, features: np.ndarray) -> np.ndarray:
        array = np.asarray(features, dtype=np.float64)
        if array.shape != (self.input_dim,):
            raise ValueError(f"expected input of shape ({self.input_dim},), got {array.shape}")
        if not np.isfinite(array).all():
            raise ValueError("model input contains non-finite values")
        return array

    def _forward(self, features: np.ndarray) -> tuple[np.ndarray, list[_ForwardCache]]:
        x = self._validate_input(features)
        caches: list[_ForwardCache] = []
        for layer in self.layers:
            norm_inputs = layer.weight @ x + layer.bias
            mean = float(np.mean(norm_inputs))
            variance = float(np.mean((norm_inputs - mean) ** 2))
            inv_std = 1.0 / math.sqrt(variance + layer.norm_eps)
            normed = (norm_inputs - mean) * inv_std
            normalized = normed * layer.norm_weight + layer.norm_bias
            gelu_output = 0.5 * normalized * (1.0 + _erf(normalized / _SQRT_2))
            caches.append(
                _ForwardCache(
                    layer=layer,
                    inputs=x,
                    norm_inputs=norm_inputs,
                    mean=mean,
                    variance=variance,
                    inv_std=inv_std,
                    normed=normed,
                    gelu_output=gelu_output,
                )
            )
            x = gelu_output
        logits = self.output_weight @ x + self.output_bias
        return logits, caches

    def logits(self, features: np.ndarray) -> np.ndarray:
        logits, _caches = self._forward(features)
        return logits

    def predict_proba(self, features: np.ndarray) -> np.ndarray:
        return _softmax(self.logits(features))

    def predict_with_input_gradient(
        self,
        features: np.ndarray,
        *,
        target_classes: tuple[int, ...] = (1, 2),
    ) -> tuple[np.ndarray, np.ndarray]:
        """Return probabilities and d(sum target probs)/d(features)."""

        logits, caches = self._forward(features)
        probabilities = _softmax(logits)
        target_sum = float(sum(probabilities[class_index] for class_index in target_classes))
        mask = np.zeros(self.num_classes, dtype=np.float64)
        for class_index in target_classes:
            mask[class_index] = 1.0
        grad_logits = probabilities * (mask - target_sum)
        grad = self.output_weight.T @ grad_logits
        for cache in reversed(caches):
            layer = cache.layer
            gelu_input = cache.normed * layer.norm_weight + layer.norm_bias
            erf_term = _erf(gelu_input / _SQRT_2)
            gelu_prime = (
                0.5 * (1.0 + erf_term)
                + gelu_input * np.exp(-0.5 * gelu_input * gelu_input) * _INV_SQRT_2PI
            )
            grad_normed = grad * gelu_prime
            grad_normalized = grad_normed * layer.norm_weight
            width = float(gelu_input.shape[0])
            grad_var = float(
                np.sum(
                    grad_normalized
                    * (cache.norm_inputs - cache.mean)
                    * (-0.5 * cache.inv_std**3)
                )
            )
            grad_mean = float(
                np.sum(grad_normalized * (-cache.inv_std))
                + grad_var * float(np.mean(-2.0 * (cache.norm_inputs - cache.mean)))
            )
            grad_inputs = (
                grad_normalized * cache.inv_std
                + grad_var * 2.0 * (cache.norm_inputs - cache.mean) / width
                + grad_mean / width
            )
            grad = layer.weight.T @ grad_inputs
        return probabilities, grad


def load_numpy_model(path: Path | str) -> NumpyRiskMLP:
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    return NumpyRiskMLP.from_dict(payload)
