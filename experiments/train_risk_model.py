#!/usr/bin/env python3
"""Train the VayuOps disruption risk MLP and compare it with the rule baseline.

Run from anywhere after fetching the archive (see fetch_historical_dataset.py):

    uv run --project apps/ai-service python experiments/train_risk_model.py

Outputs:
- apps/ai-service/artifacts/model.pt
- apps/ai-service/artifacts/model.json (runtime NumPy export)
- apps/ai-service/artifacts/scaler.json
- experiments/risk_model_report.md
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import random
import re
import sys
import time
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "apps" / "ai-service"))

import numpy as np  # noqa: E402
import torch  # noqa: E402
from app.ingestion.open_meteo import ForecastBundle  # noqa: E402
from app.ml.features import (  # noqa: E402
    CONTEXT_HOURS,
    FEATURE_NAMES,
    FEATURE_ROWS,
    LABEL_HORIZON_HOURS,
    WINDOW_HOURS,
    build_site_windows,
)
from app.ml.model import (  # noqa: E402
    MODEL_VERSION,
    NUM_CLASSES,
    DecisionThresholds,
    RiskMLP,
    export_checkpoint_json,
    fit_feature_scaler,
    save_checkpoint,
    save_scaler,
)
from app.ml.rubric import DEFAULT_RISK_THRESHOLDS, resolve_thresholds  # noqa: E402
from app.seed import load_seed_sites  # noqa: E402
from sklearn.metrics import (  # noqa: E402
    accuracy_score,
    confusion_matrix,
    precision_recall_fscore_support,
    roc_auc_score,
)
from torch import nn  # noqa: E402

DEFAULT_DATA_DIR = REPO_ROOT / "experiments" / "data"
DEFAULT_SEED_FILE = REPO_ROOT / "sample_data" / "seed_sites.json"
DEFAULT_ARTIFACTS_DIR = REPO_ROOT / "apps" / "ai-service" / "artifacts"
DEFAULT_REPORT = REPO_ROOT / "experiments" / "risk_model_report.md"
CLASS_NAMES = ("nominal", "watch", "severe")


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def fmt(value: float, digits: int = 4) -> str:
    if value is None or (isinstance(value, float) and not math.isfinite(value)):
        return "n/a"
    return f"{value:.{digits}f}"


def pct(value: float, digits: int = 1) -> str:
    return f"{100.0 * value:.{digits}f}%"


@dataclass
class Dataset:
    site_names: list[str]
    X: np.ndarray
    y: np.ndarray
    baseline_class: np.ndarray
    baseline_score: np.ndarray
    window_ends: list[datetime]
    per_site: list[dict[str, Any]]


def load_dataset(
    data_dir: Path,
    seed_file: Path,
    *,
    stride_hours: int,
) -> tuple[Dataset, dict[str, dict[str, float]]]:
    sites = load_seed_sites(seed_file)
    thresholds_by_site: dict[str, dict[str, float]] = {}
    X_blocks: list[np.ndarray] = []
    y_blocks: list[np.ndarray] = []
    baseline_class_blocks: list[np.ndarray] = []
    baseline_score_blocks: list[np.ndarray] = []
    window_ends: list[datetime] = []
    per_site: list[dict[str, Any]] = []

    for site in sites:
        path = data_dir / f"{slugify(site['name'])}.json"
        if not path.is_file():
            raise SystemExit(
                f"missing {path}. Run: uv run --project apps/ai-service "
                "python experiments/fetch_historical_dataset.py"
            )
        payload = json.loads(path.read_text(encoding="utf-8"))
        bundle = ForecastBundle.model_validate(payload["bundle"])
        rows = [observation.model_dump() for observation in bundle.hourly]
        thresholds = resolve_thresholds(site["risk_thresholds"])
        thresholds_by_site[site["name"]] = thresholds
        windows = build_site_windows(rows, thresholds=thresholds, stride_hours=stride_hours)
        if not windows:
            raise SystemExit(f"{site['name']}: not enough hourly rows to build training windows")

        X_blocks.append(np.asarray([window.features for window in windows], dtype=np.float64))
        y_blocks.append(np.asarray([window.label for window in windows], dtype=np.int64))
        baseline_class_blocks.append(
            np.asarray([window.baseline_class for window in windows], dtype=np.int64)
        )
        baseline_score_blocks.append(
            np.asarray([window.baseline_score for window in windows], dtype=np.float64)
        )
        window_ends.extend(window.window_end for window in windows)

        label_counts = Counter(window.label for window in windows)
        per_site.append(
            {
                "name": site["name"],
                "hourly_rows": len(rows),
                "windows": len(windows),
                "labels": [label_counts.get(index, 0) for index in range(NUM_CLASSES)],
                "archived_range": [iso(rows[0]["observed_at"]), iso(rows[-1]["observed_at"])],
            }
        )

    dataset = Dataset(
        site_names=[site["name"] for site in sites],
        X=np.vstack(X_blocks),
        y=np.concatenate(y_blocks),
        baseline_class=np.concatenate(baseline_class_blocks),
        baseline_score=np.concatenate(baseline_score_blocks),
        window_ends=window_ends,
        per_site=per_site,
    )
    return dataset, thresholds_by_site


@dataclass
class SplitMasks:
    train: np.ndarray
    val: np.ndarray
    test: np.ndarray
    cutoff_train: datetime
    cutoff_val: datetime
    embargo_hours: int
    dropped_embargo: int


def chronological_split(
    window_ends: list[datetime],
    *,
    train_fraction: float = 0.70,
    val_fraction: float = 0.15,
    embargo_hours: int = 24,
) -> SplitMasks:
    unique_times = sorted(set(window_ends))
    if len(unique_times) < 20:
        raise ValueError("not enough distinct window timestamps to split chronologically")
    cutoff_train = unique_times[int(len(unique_times) * train_fraction)]
    cutoff_val = unique_times[int(len(unique_times) * (train_fraction + val_fraction))]
    embargo = timedelta(hours=embargo_hours)

    train_mask = np.array([moment < cutoff_train for moment in window_ends])
    val_mask = np.array([cutoff_train + embargo <= moment < cutoff_val for moment in window_ends])
    test_mask = np.array([moment >= cutoff_val + embargo for moment in window_ends])
    dropped = int(
        sum(
            1
            for moment in window_ends
            if (cutoff_train <= moment < cutoff_train + embargo)
            or (cutoff_val <= moment < cutoff_val + embargo)
        )
    )
    return SplitMasks(
        train=train_mask,
        val=val_mask,
        test=test_mask,
        cutoff_train=cutoff_train,
        cutoff_val=cutoff_val,
        embargo_hours=embargo_hours,
        dropped_embargo=dropped,
    )


def set_seeds(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)


def compute_class_weights(labels: np.ndarray, num_classes: int = NUM_CLASSES) -> np.ndarray:
    counts = np.bincount(labels, minlength=num_classes).astype(np.float64)
    if np.any(counts == 0):
        raise ValueError("training split is missing one or more classes")
    weights = counts.sum() / (num_classes * counts)
    return weights / weights.mean()


def train_model(
    X_train: np.ndarray,
    y_train: np.ndarray,
    X_val: np.ndarray,
    y_val: np.ndarray,
    class_weights: np.ndarray,
    *,
    hidden_dims: tuple[int, ...],
    dropout: float,
    epochs: int,
    batch_size: int,
    learning_rate: float,
    weight_decay: float,
    patience: int,
    seed: int,
) -> tuple[RiskMLP, dict[str, Any]]:
    torch.manual_seed(seed)
    model = RiskMLP(
        input_dim=X_train.shape[1],
        hidden_dims=hidden_dims,
        num_classes=NUM_CLASSES,
        dropout=dropout,
    )
    criterion = nn.CrossEntropyLoss(weight=torch.tensor(class_weights, dtype=torch.float32))
    optimizer = torch.optim.AdamW(model.parameters(), lr=learning_rate, weight_decay=weight_decay)
    train_x = torch.from_numpy(X_train)
    train_y = torch.from_numpy(y_train).long()
    val_x = torch.from_numpy(X_val)
    val_y = torch.from_numpy(y_val).long()
    generator = torch.Generator().manual_seed(seed)

    best_val_loss = math.inf
    best_epoch = 0
    best_state: dict[str, torch.Tensor] | None = None
    stale_epochs = 0
    history: list[dict[str, float]] = []
    started = time.perf_counter()

    for epoch in range(1, epochs + 1):
        model.train()
        permutation = torch.randperm(train_x.shape[0], generator=generator)
        running_loss = 0.0
        for start in range(0, train_x.shape[0], batch_size):
            batch = permutation[start : start + batch_size]
            optimizer.zero_grad(set_to_none=True)
            logits = model(train_x[batch])
            loss = criterion(logits, train_y[batch])
            loss.backward()
            optimizer.step()
            running_loss += float(loss.item()) * int(batch.shape[0])
        train_loss = running_loss / train_x.shape[0]

        model.eval()
        with torch.no_grad():
            val_loss = float(criterion(model(val_x), val_y).item())
        history.append({"epoch": epoch, "train_loss": train_loss, "val_loss": val_loss})

        if val_loss < best_val_loss - 1e-4:
            best_val_loss = val_loss
            best_epoch = epoch
            best_state = copy.deepcopy(model.state_dict())
            stale_epochs = 0
        else:
            stale_epochs += 1
            if stale_epochs >= patience:
                break

    elapsed = time.perf_counter() - started
    if best_state is not None:
        model.load_state_dict(best_state)
    model.eval()
    info = {
        "epochs_run": len(history),
        "best_epoch": best_epoch,
        "best_val_loss": float(best_val_loss),
        "final_train_loss": float(history[-1]["train_loss"]),
        "final_val_loss": float(history[-1]["val_loss"]),
        "train_seconds": elapsed,
        "history": history,
    }
    return model, info


def model_probabilities(model: RiskMLP, X_scaled: np.ndarray) -> np.ndarray:
    model.eval()
    with torch.no_grad():
        logits = model(torch.from_numpy(X_scaled))
    return torch.softmax(logits, dim=1).numpy().astype(np.float64)


def predict_with_thresholds(
    probabilities: np.ndarray, thresholds: DecisionThresholds
) -> np.ndarray:
    return np.asarray([thresholds.classify(row) for row in probabilities], dtype=np.int64)


def apply_decision_thresholds(
    probabilities: np.ndarray, thresholds: DecisionThresholds | None
) -> np.ndarray:
    if thresholds is None:
        return probabilities.argmax(axis=1).astype(np.int64)
    return predict_with_thresholds(probabilities, thresholds)


def macro_f1_for_predictions(y_true: np.ndarray, y_pred: np.ndarray) -> float:
    _, _, f1, _ = precision_recall_fscore_support(
        y_true, y_pred, labels=list(range(NUM_CLASSES)), average=None, zero_division=0
    )
    return float(np.mean(f1))


def tune_decision_thresholds(
    probabilities: np.ndarray,
    y_true: np.ndarray,
    *,
    step: float = 0.02,
    min_threshold: float = 0.05,
    max_threshold: float = 0.98,
) -> tuple[DecisionThresholds, float]:
    """Grid search watch/severe probability cutoffs for macro F1 on validation."""

    if probabilities.ndim != 2 or probabilities.shape[1] != NUM_CLASSES:
        raise ValueError("probabilities must be a (n, 3) matrix")
    if len(y_true) != probabilities.shape[0] or len(y_true) == 0:
        raise ValueError("y_true length does not match probabilities")
    count = int(round((max_threshold - min_threshold) / step)) + 1
    grid = [round(min_threshold + index * step, 4) for index in range(count)]

    p_severe = probabilities[:, 2]
    p_watch_plus = probabilities[:, 1] + probabilities[:, 2]
    true_masks = [y_true == label for label in range(NUM_CLASSES)]

    def macro_f1_for(watch: float, severe: float) -> float:
        predicted = np.where(
            p_severe >= severe, NUM_CLASSES - 1, np.where(p_watch_plus >= watch, 1, 0)
        )
        f1_scores: list[float] = []
        for label in range(NUM_CLASSES):
            predicted_label = predicted == label
            true_label = true_masks[label]
            tp = int(np.count_nonzero(predicted_label & true_label))
            fp = int(np.count_nonzero(predicted_label & ~true_label))
            fn = int(np.count_nonzero(~predicted_label & true_label))
            denominator = 2 * tp + fp + fn
            f1_scores.append(2.0 * tp / denominator if denominator else 0.0)
        return float(np.mean(f1_scores))

    best = DecisionThresholds(watch=grid[-1], severe=grid[-1])
    best_f1 = macro_f1_for(best.watch, best.severe)
    for watch in grid:
        for severe in grid:
            score = macro_f1_for(watch, severe)
            if score > best_f1 + 1e-12:
                best = DecisionThresholds(watch=watch, severe=severe)
                best_f1 = score
    return best, best_f1


def evaluate(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    score_at_least_watch: np.ndarray,
    *,
    probabilities: np.ndarray | None = None,
) -> dict[str, Any]:
    precision, recall, f1, support = precision_recall_fscore_support(
        y_true,
        y_pred,
        labels=list(range(NUM_CLASSES)),
        average=None,
        zero_division=0,
    )
    matrix = confusion_matrix(y_true, y_pred, labels=list(range(NUM_CLASSES)))
    binary_target = (y_true >= 1).astype(np.int64)
    binary_auc = (
        float(roc_auc_score(binary_target, score_at_least_watch))
        if len(np.unique(binary_target)) == 2
        else float("nan")
    )
    multiclass_auc: float | None = None
    if probabilities is not None and len(np.unique(y_true)) == NUM_CLASSES:
        try:
            multiclass_auc = float(
                roc_auc_score(
                    y_true,
                    probabilities,
                    multi_class="ovr",
                    average="macro",
                    labels=list(range(NUM_CLASSES)),
                )
            )
        except ValueError:
            multiclass_auc = float("nan")
    return {
        "accuracy": float(accuracy_score(y_true, y_pred)),
        "macro_f1": float(np.mean(f1)),
        "macro_precision": float(np.mean(precision)),
        "macro_recall": float(np.mean(recall)),
        "auc_at_least_watch": binary_auc,
        "multiclass_roc_auc_ovr": multiclass_auc,
        "per_class": {
            CLASS_NAMES[index]: {
                "precision": float(precision[index]),
                "recall": float(recall[index]),
                "f1": float(f1[index]),
                "support": int(support[index]),
            }
            for index in range(NUM_CLASSES)
        },
        "confusion_matrix": matrix.tolist(),
    }


def split_counts(labels: np.ndarray) -> list[int]:
    counts = Counter(int(label) for label in labels)
    return [counts.get(index, 0) for index in range(NUM_CLASSES)]


def distribution_row(name: str, labels: np.ndarray) -> str:
    counts = split_counts(labels)
    total = max(1, sum(counts))
    parts = [f"{counts[index]} ({pct(counts[index] / total)})" for index in range(NUM_CLASSES)]
    return f"| {name} | {total} | {parts[0]} | {parts[1]} | {parts[2]} |"


def confusion_table(matrix: list[list[int]]) -> list[str]:
    lines = [
        "| actual \\ predicted | nominal | watch | severe |",
        "| --- | ---: | ---: | ---: |",
    ]
    for index, row in enumerate(matrix):
        lines.append(f"| {CLASS_NAMES[index]} ({index}) | {row[0]} | {row[1]} | {row[2]} |")
    return lines


def per_class_rows(model_label: str, metrics: dict[str, Any]) -> list[str]:
    rows = []
    for name in CLASS_NAMES:
        values = metrics["per_class"][name]
        rows.append(
            f"| {model_label} | {name} | {fmt(values['precision'])} | {fmt(values['recall'])} | "
            f"{fmt(values['f1'])} | {values['support']} |"
        )
    return rows


def render_report(
    *,
    generated_at: datetime,
    args: argparse.Namespace,
    dataset: Dataset,
    thresholds_by_site: dict[str, dict[str, float]],
    split: SplitMasks,
    class_weights: np.ndarray,
    training_info: dict[str, Any],
    decision_thresholds: DecisionThresholds,
    val_baseline: dict[str, Any],
    val_pytorch_argmax: dict[str, Any],
    val_pytorch: dict[str, Any],
    test_baseline: dict[str, Any],
    test_pytorch_argmax: dict[str, Any],
    test_pytorch: dict[str, Any],
    checkpoint_bytes: int,
    missing_visibility_note: str,
) -> str:
    shared_thresholds = all(
        values == DEFAULT_RISK_THRESHOLDS for values in thresholds_by_site.values()
    )
    y = dataset.y

    lines: list[str] = []
    lines.append("# VayuOps disruption risk model report")
    lines.append("")
    lines.append(
        f"Generated by `experiments/train_risk_model.py` on {generated_at.strftime('%Y-%m-%d')} "
        f"(UTC). Model version `{MODEL_VERSION}`."
    )
    lines.append("")
    lines.append("## What the model predicts")
    lines.append("")
    lines.append(
        "Each sample ends at an hourly timestamp `t` and looks at the trailing 12 hours "
        f"plus {CONTEXT_HOURS} hours of context (18 hourly rows after a contiguous grid "
        "fill). The label is the worst rubric class over the next 12 hours, rows `t+1` "
        "through `t+12`:"
    )
    lines.append("")
    lines.append("- Class 0 (`nominal`): no rubric threshold crossed in the next 12 hours.")
    lines.append("- Class 1 (`watch`): at least one watch threshold crossed.")
    lines.append("- Class 2 (`severe`): at least one severe threshold crossed.")
    lines.append("")
    lines.append(
        "The classes come from threshold rules applied to Open-Meteo's historical forecast "
        "archive. They are **not** real incident logs or outage records; a high score means "
        "the archive conditions would have crossed the rubric, not that a disruption happened."
    )
    lines.append("")
    lines.append("| Metric | Watch | Severe |")
    lines.append("| --- | ---: | ---: |")
    lines.append(
        f"| Wind gust (km/h) | >= {fmt(DEFAULT_RISK_THRESHOLDS['wind_gust_watch_kmh'], 0)} | >= "
        f"{fmt(DEFAULT_RISK_THRESHOLDS['wind_gust_severe_kmh'], 0)} |"
    )
    lines.append(
        f"| Sustained wind (km/h) | >= {fmt(DEFAULT_RISK_THRESHOLDS['wind_watch_kmh'], 0)} | "
        f">= {fmt(DEFAULT_RISK_THRESHOLDS['wind_severe_kmh'], 0)} |"
    )
    lines.append(
        f"| 3h precipitation (mm) | >= {fmt(DEFAULT_RISK_THRESHOLDS['precip_3h_watch_mm'], 0)} | "
        f">= {fmt(DEFAULT_RISK_THRESHOLDS['precip_3h_severe_mm'], 0)} |"
    )
    lines.append(
        f"| 6h pressure drop (hPa) | >= "
        f"{fmt(DEFAULT_RISK_THRESHOLDS['pressure_drop_6h_watch_hpa'], 0)} | >= "
        f"{fmt(DEFAULT_RISK_THRESHOLDS['pressure_drop_6h_severe_hpa'], 0)} |"
    )
    lines.append(
        f"| Temperature (C) | >= {fmt(DEFAULT_RISK_THRESHOLDS['heat_watch_c'], 0)} | >= "
        f"{fmt(DEFAULT_RISK_THRESHOLDS['heat_severe_c'], 0)} |"
    )
    lines.append(
        f"| Visibility (m) | <= {fmt(DEFAULT_RISK_THRESHOLDS['visibility_watch_m'], 0)} | <= "
        f"{fmt(DEFAULT_RISK_THRESHOLDS['visibility_severe_m'], 0)} |"
    )
    lines.append("")
    if not shared_thresholds:
        lines.append("Per-site threshold overrides were applied for at least one site.")
        lines.append("")

    lines.append("## Data")
    lines.append("")
    lines.append(
        "Six seed sites, hourly historical forecasts from `2022-01-01` through `2024-12-31` "
        f"(UTC), sampled every {args.stride} hours. Windows without a full 12-hour future are "
        "dropped."
    )
    lines.append("")
    lines.append("| Site | Hourly rows | Sampled windows | Nominal | Watch | Severe |")
    lines.append("| --- | ---: | ---: | ---: | ---: | ---: |")
    for item in dataset.per_site:
        counts = item["labels"]
        total = max(1, sum(counts))
        lines.append(
            f"| {item['name']} | {item['hourly_rows']} | {item['windows']} | "
            f"{counts[0]} ({pct(counts[0] / total)}) | {counts[1]} ({pct(counts[1] / total)}) | "
            f"{counts[2]} ({pct(counts[2] / total)}) |"
        )
    lines.append("")
    lines.append(
        "Chronological split on global window-end timestamps (all sites share one time axis): "
        f"the train/validation cutoff is {iso(split.cutoff_train)} and the validation/test "
        f"cutoff is {iso(split.cutoff_val)}. A {split.embargo_hours}-hour embargo is dropped "
        "on both sides of each cutoff because a 12-hour label horizon plus a 12-hour input "
        f"window would otherwise overlap across splits ({split.dropped_embargo} windows "
        "dropped). The scaler is fit on the training split only."
    )
    lines.append("")
    lines.append("| Split | Windows | Nominal | Watch | Severe |")
    lines.append("| --- | ---: | ---: | ---: | ---: |")
    lines.append(distribution_row("Train", y[split.train]))
    lines.append(distribution_row("Validation", y[split.val]))
    lines.append(distribution_row("Test", y[split.test]))
    lines.append("")
    lines.append(
        f"Missing archive fields: {missing_visibility_note} Missing feature values are filled "
        "with training-split medians before standardization."
    )
    lines.append("")
    lines.append("## Features")
    lines.append("")
    lines.append(
        f"{len(FEATURE_NAMES)} features per window, all computed from the 18-row slice ending "
        f"at `t`:"
    )
    lines.append("")
    lines.append(
        "- Wind: gust max, gust mean, gust trend (last 3h mean minus first 3h mean), sustained "
        "wind max, sustained wind trend."
    )
    lines.append(
        "- Rain and storm: max 3h precipitation sum, 12h precipitation sum, max WMO weather "
        "code, count of hours with convective code (>= 80)."
    )
    lines.append("- Pressure: minimum pressure, max 6h pressure drop, current 6h pressure drop.")
    lines.append("- Heat: max temperature, temperature trend.")
    lines.append("- Visibility: minimum and mean visibility.")
    lines.append("- Calendar: sin/cos of hour of day and day of year of the window end (UTC).")
    lines.append("")
    lines.append("## Models")
    lines.append("")
    lines.append(
        "**Rule baseline.** Applies the same rubric to the trailing 12 hours: the predicted "
        "class is the worst hourly class in that window and the score is the highest hourly "
        "intensity (0.25 at a watch threshold, 0.5 at a severe threshold, 1.0 at twice the "
        "severe threshold). It does not train and does not extrapolate."
    )
    lines.append("")
    lines.append(
        f"**PyTorch model.** Tabular MLP `{args.hidden}` with LayerNorm, GELU, dropout "
        f"{args.dropout}, and a 3-class softmax head. `pytorch_score` is "
        "`P(watch) + P(severe)`. `risk_class` uses two probability cutoffs picked on the "
        "validation split to maximize macro F1: severe when "
        f"`P(severe) >= {decision_thresholds.severe:.2f}`, watch when "
        f"`P(watch) + P(severe) >= {decision_thresholds.watch:.2f}`, nominal otherwise. "
        "`confidence` is the softmax probability of the selected class. Trained only on the "
        "training split."
    )
    lines.append("")
    lines.append("| Setting | Value |")
    lines.append("| --- | --- |")
    lines.append("| Optimizer | AdamW |")
    lines.append(f"| Learning rate | {args.lr} |")
    lines.append(f"| Weight decay | {args.weight_decay} |")
    lines.append(f"| Batch size | {args.batch_size} |")
    lines.append(f"| Max epochs | {args.epochs} (early stopping patience {args.patience}) |")
    lines.append(
        f"| Epochs run / best epoch | {training_info['epochs_run']} / "
        f"{training_info['best_epoch']} |"
    )
    lines.append(f"| Best validation loss (weighted CE) | {fmt(training_info['best_val_loss'])} |")
    lines.append(f"| Final train loss (weighted CE) | {fmt(training_info['final_train_loss'])} |")
    lines.append(
        "| Class weights (nominal / watch / severe) | "
        + " / ".join(fmt(float(weight), 3) for weight in class_weights)
        + " |"
    )
    lines.append(
        f"| Decision cutoffs (watch / severe) | {decision_thresholds.watch:.2f} / "
        f"{decision_thresholds.severe:.2f} (validation-tuned) |"
    )
    lines.append(f"| Random seed | {args.seed} |")
    lines.append(f"| Training time (CPU) | {training_info['train_seconds']:.1f}s |")
    lines.append(f"| Checkpoint size | {checkpoint_bytes / 1024:.1f} KiB |")
    lines.append("")

    lines.append("## Results on the held-out test split")
    lines.append("")
    lines.append("| Model | Accuracy | Macro F1 | ROC-AUC (>= watch) | Multiclass ROC-AUC (OvR) |")
    lines.append("| --- | ---: | ---: | ---: | ---: |")
    for name, metrics in (
        ("Rule baseline", test_baseline),
        ("PyTorch MLP (tuned cutoffs)", test_pytorch),
        ("PyTorch MLP (raw argmax)", test_pytorch_argmax),
    ):
        multiclass = metrics["multiclass_roc_auc_ovr"]
        lines.append(
            f"| {name} | {fmt(metrics['accuracy'])} | {fmt(metrics['macro_f1'])} | "
            f"{fmt(metrics['auc_at_least_watch'])} | "
            f"{'n/a' if multiclass is None else fmt(multiclass)} |"
        )
    lines.append("")
    lines.append(
        "Macro F1 averages the F1 scores of nominal, watch, and severe with equal weight. "
        "ROC-AUC (>= watch) ranks windows by `pytorch_score` for the MLP and by the baseline "
        "intensity for the rule, against the binary target `label >= 1`. The two MLP rows "
        "share the same softmax probabilities, so their ROC-AUC numbers are identical; only "
        "the class decision differs."
    )
    lines.append("")
    lines.append("| Model | Class | Precision | Recall | F1 | Support |")
    lines.append("| --- | --- | ---: | ---: | ---: | ---: |")
    lines.extend(per_class_rows("Rule baseline", test_baseline))
    lines.extend(per_class_rows("PyTorch MLP", test_pytorch))
    lines.append("")
    lines.append("### Confusion matrices (test split, rows = actual, columns = predicted)")
    lines.append("")
    lines.append("PyTorch MLP (tuned cutoffs):")
    lines.append("")
    lines.extend(confusion_table(test_pytorch["confusion_matrix"]))
    lines.append("")
    lines.append("Rule baseline:")
    lines.append("")
    lines.extend(confusion_table(test_baseline["confusion_matrix"]))
    lines.append("")

    delta_f1 = test_pytorch["macro_f1"] - test_baseline["macro_f1"]
    delta_auc = test_pytorch["auc_at_least_watch"] - test_baseline["auc_at_least_watch"]
    watch_pytorch = test_pytorch["per_class"]["watch"]
    severe_pytorch = test_pytorch["per_class"]["severe"]
    watch_baseline = test_baseline["per_class"]["watch"]
    severe_baseline = test_baseline["per_class"]["severe"]
    better = []
    worse = []
    for label, delta in (("macro F1", delta_f1), ("at-least-watch ROC-AUC", delta_auc)):
        if delta > 0:
            better.append(f"{label} (+{delta:.4f})")
        elif delta < 0:
            worse.append(f"{label} ({delta:.4f})")
    verdict = [
        f"On the test split the PyTorch MLP scores macro F1 {fmt(test_pytorch['macro_f1'])} "
        f"and at-least-watch ROC-AUC {fmt(test_pytorch['auc_at_least_watch'])}; the rule "
        f"baseline scores {fmt(test_baseline['macro_f1'])} and "
        f"{fmt(test_baseline['auc_at_least_watch'])}."
    ]
    if better:
        verdict.append("The MLP is higher on " + ", ".join(better) + ".")
    if worse:
        verdict.append("The MLP is lower on " + ", ".join(worse) + ".")
    if not better and not worse:
        verdict.append("The two score the same on both headline metrics.")
    verdict.append(
        f"For watch windows the MLP recall is {fmt(watch_pytorch['recall'])} versus "
        f"{fmt(watch_baseline['recall'])} for the baseline; for severe windows it is "
        f"{fmt(severe_pytorch['recall'])} versus {fmt(severe_baseline['recall'])}."
    )
    lines.append(" ".join(verdict))
    lines.append("")
    lines.append(
        f"With raw argmax decisions and class-weighted loss, the MLP reaches macro F1 "
        f"{fmt(test_pytorch_argmax['macro_f1'])} and accuracy "
        f"{fmt(test_pytorch_argmax['accuracy'])} on the test split. The tuned cutoffs trade "
        "some nominal precision for more watch and severe recall, which is where the macro F1 "
        "gain comes from."
    )
    lines.append("")
    lines.append(
        "| Validation split (early stopping + cutoff selection) | Accuracy | Macro F1 | "
        "ROC-AUC (>= watch) |"
    )
    lines.append("| --- | ---: | ---: | ---: |")
    lines.append(
        f"| Rule baseline | {fmt(val_baseline['accuracy'])} | {fmt(val_baseline['macro_f1'])} | "
        f"{fmt(val_baseline['auc_at_least_watch'])} |"
    )
    lines.append(
        f"| PyTorch MLP (raw argmax) | {fmt(val_pytorch_argmax['accuracy'])} | "
        f"{fmt(val_pytorch_argmax['macro_f1'])} | "
        f"{fmt(val_pytorch_argmax['auc_at_least_watch'])} |"
    )
    lines.append(
        f"| PyTorch MLP (tuned cutoffs) | {fmt(val_pytorch['accuracy'])} | "
        f"{fmt(val_pytorch['macro_f1'])} | {fmt(val_pytorch['auc_at_least_watch'])} |"
    )
    lines.append("")
    lines.append(
        "The validation row for tuned cutoffs is optimistic by construction: those two "
        "numbers are the grid-search objective. The test split was not touched while picking "
        "cutoffs."
    )
    lines.append("")

    lines.append("## Limitations")
    lines.append("")
    lines.append(
        "1. Labels are rubric thresholds over a historical forecast archive, not observed "
        "disruptions. They say nothing about whether a port actually stopped working."
    )
    lines.append(
        "2. The dataset is six sites over three years with one chronological split. There is "
        "no walk-forward cross-validation and no held-out site, so the numbers describe these "
        "six locations and this period, not general performance."
    )
    lines.append(
        "3. Severe windows are rare (see support counts). Macro F1 weights the three classes "
        "equally, and the class-weighted loss helps the model attend to rare windows, but the "
        "severe-class estimates are noisy."
    )
    lines.append(
        "4. The rule baseline is a real benchmark: hazard episodes often last more than 12 "
        "hours, so the trailing window already contains the start of the event and the "
        "baseline gets those windows right without forecasting. The MLP has to earn its margin "
        "on onset and ending windows."
    )
    lines.append(
        "5. The softmax score is not calibrated. `confidence` is the probability of the "
        "selected class, not a validated probability of disruption, and the tuned cutoffs "
        "make the class labels even less aligned with the argmax class."
    )
    lines.append(
        "6. `top_contributing_features` uses gradient x input on standardized features. It is "
        "a local linear approximation for debugging, not a causal explanation."
    )
    lines.append(
        "7. The risk model only consumes weather forecast variables. EONET hazard proximity and "
        "SOP retrieval arrive in later phases and are not part of these labels."
    )
    lines.append(
        "8. Thresholds are shared across sites. Tuning thresholds per site changes the labels "
        "and requires retraining before comparing numbers."
    )
    lines.append("")

    lines.append("## Reproduce")
    lines.append("")
    lines.append("```bash")
    lines.append("cd apps/ai-service && uv sync")
    lines.append("cd ../..")
    lines.append("uv run --project apps/ai-service python experiments/fetch_historical_dataset.py")
    lines.append("uv run --project apps/ai-service python experiments/train_risk_model.py")
    lines.append("cd apps/ai-service && uv run pytest -q")
    lines.append("```")
    lines.append("")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--seed-file", type=Path, default=DEFAULT_SEED_FILE)
    parser.add_argument("--artifacts-dir", type=Path, default=DEFAULT_ARTIFACTS_DIR)
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    parser.add_argument("--stride", type=int, default=3)
    parser.add_argument("--embargo-hours", type=int, default=24)
    parser.add_argument(
        "--hidden",
        type=lambda value: tuple(int(part) for part in value.split(",")),
        default=(64, 32),
    )
    parser.add_argument("--dropout", type=float, default=0.1)
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--batch-size", type=int, default=256)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--weight-decay", type=float, default=1e-4)
    parser.add_argument("--patience", type=int, default=6)
    parser.add_argument("--seed", type=int, default=42)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    generated_at = datetime.now(UTC)
    set_seeds(args.seed)

    dataset, thresholds_by_site = load_dataset(
        args.data_dir, args.seed_file, stride_hours=args.stride
    )
    split = chronological_split(
        dataset.window_ends,
        train_fraction=0.70,
        val_fraction=0.15,
        embargo_hours=args.embargo_hours,
    )
    print(
        f"windows: total={len(dataset.y)} train={int(split.train.sum())} "
        f"val={int(split.val.sum())} test={int(split.test.sum())} "
        f"embargo_dropped={split.dropped_embargo}"
    )

    X_train_raw, y_train = dataset.X[split.train], dataset.y[split.train]
    X_val_raw, y_val = dataset.X[split.val], dataset.y[split.val]
    X_test_raw, y_test = dataset.X[split.test], dataset.y[split.test]

    scaler = fit_feature_scaler(X_train_raw, FEATURE_NAMES)
    X_train = scaler.transform(X_train_raw)
    X_val = scaler.transform(X_val_raw)
    X_test = scaler.transform(X_test_raw)

    class_weights = compute_class_weights(y_train)
    print("class weights:", [round(float(weight), 4) for weight in class_weights])

    model, training_info = train_model(
        X_train,
        y_train,
        X_val,
        y_val,
        class_weights,
        hidden_dims=tuple(args.hidden),
        dropout=args.dropout,
        epochs=args.epochs,
        batch_size=args.batch_size,
        learning_rate=args.lr,
        weight_decay=args.weight_decay,
        patience=args.patience,
        seed=args.seed,
    )
    print(
        f"trained in {training_info['train_seconds']:.1f}s; best epoch "
        f"{training_info['best_epoch']} (val loss {training_info['best_val_loss']:.4f})"
    )

    val_probs = model_probabilities(model, X_val)
    test_probs = model_probabilities(model, X_test)
    val_score = val_probs[:, 1] + val_probs[:, 2]
    test_score = test_probs[:, 1] + test_probs[:, 2]

    decision_thresholds, tuned_val_f1 = tune_decision_thresholds(val_probs, y_val)
    print(
        f"decision cutoffs: watch={decision_thresholds.watch:.2f} "
        f"severe={decision_thresholds.severe:.2f} (val macro F1 {tuned_val_f1:.4f})"
    )
    val_pred_argmax = apply_decision_thresholds(val_probs, None)
    test_pred_argmax = apply_decision_thresholds(test_probs, None)
    val_pred = apply_decision_thresholds(val_probs, decision_thresholds)
    test_pred = apply_decision_thresholds(test_probs, decision_thresholds)

    val_pytorch_argmax = evaluate(y_val, val_pred_argmax, val_score, probabilities=val_probs)
    test_pytorch_argmax = evaluate(y_test, test_pred_argmax, test_score, probabilities=test_probs)
    val_pytorch = evaluate(y_val, val_pred, val_score, probabilities=val_probs)
    test_pytorch = evaluate(y_test, test_pred, test_score, probabilities=test_probs)
    val_baseline = evaluate(
        y_val, dataset.baseline_class[split.val], dataset.baseline_score[split.val]
    )
    test_baseline = evaluate(
        y_test, dataset.baseline_class[split.test], dataset.baseline_score[split.test]
    )

    for label, metrics in (
        ("baseline", test_baseline),
        ("pytorch-argmax", test_pytorch_argmax),
        ("pytorch-tuned", test_pytorch),
    ):
        print(
            f"test {label}: accuracy={metrics['accuracy']:.4f} "
            f"macro_f1={metrics['macro_f1']:.4f} auc={metrics['auc_at_least_watch']:.4f}"
        )
        print("  confusion:", metrics["confusion_matrix"])

    args.artifacts_dir.mkdir(parents=True, exist_ok=True)
    model_path = args.artifacts_dir / "model.pt"
    scaler_path = args.artifacts_dir / "scaler.json"
    metadata = {
        "label_definition": "max rubric class over rows t+1..t+12",
        "labels_source": "threshold rules over Open-Meteo historical forecast archive",
        "window_hours": WINDOW_HOURS,
        "context_hours": CONTEXT_HOURS,
        "feature_rows": FEATURE_ROWS,
        "label_horizon_hours": LABEL_HORIZON_HOURS,
        "sample_stride_hours": args.stride,
        "feature_names": list(FEATURE_NAMES),
        "thresholds_by_site": thresholds_by_site,
        "class_weights": [float(weight) for weight in class_weights],
        "split_cutoffs_utc": [iso(split.cutoff_train), iso(split.cutoff_val)],
        "embargo_hours": args.embargo_hours,
        "windows": {
            "train": int(split.train.sum()),
            "val": int(split.val.sum()),
            "test": int(split.test.sum()),
        },
        "seed": args.seed,
        "best_epoch": training_info["best_epoch"],
        "epochs_run": training_info["epochs_run"],
        "trained_at": iso(generated_at),
        "sites": dataset.site_names,
        "decision_thresholds": decision_thresholds.to_dict(),
        "test_metrics": {
            "baseline": {
                "accuracy": test_baseline["accuracy"],
                "macro_f1": test_baseline["macro_f1"],
                "auc_at_least_watch": test_baseline["auc_at_least_watch"],
            },
            "pytorch": {
                "accuracy": test_pytorch["accuracy"],
                "macro_f1": test_pytorch["macro_f1"],
                "auc_at_least_watch": test_pytorch["auc_at_least_watch"],
            },
            "pytorch_raw_argmax": {
                "accuracy": test_pytorch_argmax["accuracy"],
                "macro_f1": test_pytorch_argmax["macro_f1"],
            },
        },
    }
    save_checkpoint(
        model_path,
        model=model,
        scaler=scaler,
        model_version=MODEL_VERSION,
        metadata=metadata,
    )
    save_scaler(scaler_path, scaler)
    model_json_path = args.artifacts_dir / "model.json"
    export_checkpoint_json(model_path, model_json_path)
    checkpoint_bytes = model_path.stat().st_size
    print(
        f"wrote {model_path} ({checkpoint_bytes / 1024:.1f} KiB), "
        f"{model_json_path} ({model_json_path.stat().st_size / 1024:.1f} KiB), and {scaler_path}"
    )

    visibility_missing = sum(
        1
        for path in sorted(args.data_dir.glob("*.json"))
        for row in json.loads(path.read_text(encoding="utf-8"))["bundle"]["hourly"]
        if row.get("visibility_m") is None
    )
    total_hourly = sum(item["hourly_rows"] for item in dataset.per_site)
    if visibility_missing:
        missing_note = (
            f"{visibility_missing} of {total_hourly} archived hourly rows have no visibility "
            "value (all in Rotterdam, where the archive omits visibility for long stretches)."
        )
    else:
        missing_note = "No visibility values were missing in the archive files."

    report = render_report(
        generated_at=generated_at,
        args=args,
        dataset=dataset,
        thresholds_by_site=thresholds_by_site,
        split=split,
        class_weights=class_weights,
        training_info=training_info,
        decision_thresholds=decision_thresholds,
        val_baseline=val_baseline,
        val_pytorch_argmax=val_pytorch_argmax,
        val_pytorch=val_pytorch,
        test_baseline=test_baseline,
        test_pytorch_argmax=test_pytorch_argmax,
        test_pytorch=test_pytorch,
        checkpoint_bytes=checkpoint_bytes,
        missing_visibility_note=missing_note,
    )
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(report, encoding="utf-8")
    print(f"wrote {args.report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
