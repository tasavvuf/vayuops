#!/usr/bin/env python3
"""Export the trained PyTorch checkpoint to the runtime NumPy JSON artifact.

Run from the repo root with the ai-service environment (train extra installed):

    uv run --project apps/ai-service python experiments/export_risk_model.py

Outputs:
- apps/ai-service/artifacts/model.json
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "apps" / "ai-service"))

from app.ml.model import export_checkpoint_json  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--checkpoint",
        type=Path,
        default=REPO_ROOT / "apps" / "ai-service" / "artifacts" / "model.pt",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=REPO_ROOT / "apps" / "ai-service" / "artifacts" / "model.json",
    )
    args = parser.parse_args()
    artifact = export_checkpoint_json(args.checkpoint, args.output)
    layers = len(artifact["layers"])
    print(
        f"wrote {args.output} ({args.output.stat().st_size / 1024:.1f} KiB, "
        f"{layers} hidden layers, {artifact['num_classes']} classes)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
