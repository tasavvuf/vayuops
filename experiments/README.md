# experiments

Offline training and evaluation scripts that do not ship in the service runtime.

- `fetch_historical_dataset.py`: downloads hourly historical forecast archives from Open-Meteo (2022-01-01 through 2024-12-31 by default) for the six seed sites into `experiments/data/` (gitignored). Existing site files are skipped unless `--force` is passed; `--site`, `--start`, `--end`, and `--concurrency` are available.
- `train_risk_model.py`: builds 18-hour feature windows with 12-hour ahead labels from the archive, splits chronologically by global timestamp with a 24-hour embargo, fits the scaler on the training split only, trains the CPU MLP with class weights and early stopping, and tunes class probability cutoffs on the validation split. It writes `apps/ai-service/artifacts/model.pt` and `scaler.json` (small enough to commit), evaluates the rule baseline and the MLP on the held-out test split, and regenerates `experiments/risk_model_report.md`.
- `risk_model_report.md`: generated report with the exact split sizes, class distribution, per-class precision/recall/F1, ROC-AUC, confusion matrices, and the limitations of the labels and evaluation.
- `compare_rag.py`: ingests the four sample SOP PDFs into a workspace through the same `RagService` used by `/rag/ingest`, then runs dense, lexical, and hybrid search on a fixed query list and prints top citations with their ranks and RRF scores. Uses whichever store `Settings` resolves (`DATABASE_URL` or local SQLite) and the real MiniLM embedder. Use `--workspace`, `--mode`, `--limit`, `--query`, and `--json-output` to narrow a run; the JSON output is written wherever you point it (keep it under `experiments/data/` so git ignores it).
- `rag_notes.md`: hand-written notes from one local Postgres + pgvector run on the sample SOPs, including latency figures, where lexical and dense search disagreed, an RRF failure mode when the lexical list is short, and reasons to keep the reranker off by default.

Run from the repo root with the service's dev environment so PyTorch, scikit-learn, and numpy resolve from the same lockfile:

```bash
cd apps/ai-service && uv sync && cd ../..
uv run --project apps/ai-service python experiments/fetch_historical_dataset.py
uv run --project apps/ai-service python experiments/train_risk_model.py
uv run --project apps/ai-service python experiments/compare_rag.py --workspace demo
```

The training script accepts a few knobs for quick experiments: `--stride`, `--embargo-hours`, `--hidden 64,32`, `--epochs`, `--batch-size`, `--lr`, `--weight-decay`, `--patience`, `--seed`, and alternate `--data-dir` / `--artifacts-dir` / `--report` paths. CI does not download the archive; tests use committed fixtures and the committed artifacts.
