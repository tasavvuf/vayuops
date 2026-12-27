# experiments

Offline training and evaluation scripts that do not ship in the service runtime.

- `fetch_historical_dataset.py`: downloads hourly historical forecast archives from Open-Meteo into `experiments/data/` (gitignored).
- `train_risk_model.py`: trains the rule baseline and the PyTorch disruption severity model, writes `apps/ai-service/artifacts/model.pt` and `scaler.json`, and regenerates `experiments/risk_model_report.md`.

Run from `apps/ai-service` with the dev environment so PyTorch and scikit-learn resolve from the same lockfile:

```bash
cd apps/ai-service
uv run python ../../experiments/fetch_historical_dataset.py
uv run python ../../experiments/train_risk_model.py
```
