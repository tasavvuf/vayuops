"""Keyless hashing embedder used only by deterministic CI smoke runs.

It keeps the eval suite runnable on a fresh checkout without API keys. Scores
from this embedder are not comparable to the hosted Gemini vectors used by the
service, so the eval report labels runs that use it.
"""

from __future__ import annotations

import hashlib
import math
import re
from collections.abc import Sequence

_TOKEN_RE = re.compile(r"[a-z0-9]+")


class HashingEmbedder:
    """Deterministic 384-dim bag-of-tokens embedder with unit output vectors."""

    model_name = "eval/hash-embedder"
    dimension = 384

    def encode(
        self,
        texts: Sequence[str],
        *,
        batch_size: int | None = None,
        task_type: str = "RETRIEVAL_DOCUMENT",
    ) -> list[list[float]]:
        del batch_size, task_type
        rows: list[list[float]] = []
        for text in texts:
            vector = [0.0] * self.dimension
            for token in _TOKEN_RE.findall(text.lower()):
                digest = hashlib.sha256(token.encode()).digest()
                index = int.from_bytes(digest[:4], "big") % self.dimension
                vector[index] += 1.0
            norm = math.sqrt(sum(value * value for value in vector)) or 1.0
            rows.append([value / norm for value in vector])
        return rows
