"""Guard the Render runtime against accidentally importing training libraries."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]


def test_runtime_imports_do_not_load_torch_or_sentence_transformers() -> None:
    code = """
import sys
from pathlib import Path

from app.config import SERVICE_ROOT
from app.main import create_app
from app.ml.predictor import RiskPredictor

predictor = RiskPredictor.from_artifacts(SERVICE_ROOT / "artifacts")
assert predictor.model.input_dim == 20
heavy = [name for name in ("torch", "sentence_transformers") if name in sys.modules]
assert not heavy, f"runtime imported optional training libraries: {heavy}"
"""
    subprocess.run(
        [sys.executable, "-c", code],
        cwd=SERVICE_ROOT,
        check=True,
        timeout=60,
    )
