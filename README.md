# VayuOps

VayuOps is an operations agent for extreme weather and satellite disruption at ports, container yards, energy corridors, and solar sites. It watches forecasts and open natural-hazard events, scores operational risk, retrieves the right SOP steps, drafts a response, and delivers webhooks only after a human operator approves or edits the action.

The name pairs *vayu* (wind) with operations. The repo is public at [tasavvuf/vayuops](https://github.com/tasavvuf/vayuops).

## Why two runtimes

- **Node.js + TypeScript** runs the API gateway (Express) and the operator console (Next.js, Phase 4). Auth, approvals, webhook signing, and streaming UIs are well served by that stack.
- **Python** runs the AI service (FastAPI). PyTorch, sentence-transformers, document parsing, and LangGraph are Python-first, so the ML and agent code stays where the ecosystem lives.

The two sides talk over plain JSON. Wire contracts use snake_case and live in `packages/shared-types`.

Hardware note: this is developed on a ThinkPad with about 7.5 GiB RAM and no GPU. The risk model is a small CPU PyTorch network, embeddings use `sentence-transformers/all-MiniLM-L6-v2`, and LLM calls go to hosted APIs (Gemini primary, OpenAI optional fallback). No local 7B/8B LLM is used anywhere.

## Repo layout

```
apps/
  ai-service/        FastAPI: ingestion, PyTorch risk model, RAG, agent runtime
  gateway/           Express + TypeScript: auth, approvals, webhook delivery
  web/               Next.js operator console (placeholder until Phase 4)
packages/
  shared-types/      JSON wire contracts shared by gateway and web
infra/sql/           Postgres + pgvector schema
experiments/         Training and retrieval scripts, artifacts, and reports
sample_data/         Seed sites, synthetic SOP PDFs, and fixture data
evals/               Regression cases exported from operator feedback
```

## Status

- [x] Phase 0: repo scaffold, Postgres + pgvector schema, compose file, CI, design rules
- [x] Phase 1: Open-Meteo and NASA EONET v3 ingestion, seed sites, rule baseline, CPU PyTorch risk model, FastAPI endpoints
- [x] Phase 2: synthetic SOP PDFs, heading-aware chunking, MiniLM embeddings, hybrid pgvector + lexical RAG with RRF, opt-in reranker
- [ ] Phase 3: gateway auth, approvals, HMAC webhook delivery, idempotency, LangGraph agent with human-in-the-loop
- [ ] Phase 4: Next.js dispatch console following `DESIGN.md`

## Phase 1: ingestion and risk scoring

The AI service stores data in SQLite by default (or Postgres when `DATABASE_URL` is set), seeds six operational sites on startup, ingests live weather forecasts and open NASA EONET v3 hazard events, and scores 12-hour ahead disruption risk with a small PyTorch MLP. The rule baseline is kept beside the model so every prediction reports both scores.

### HTTP endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Service version, store kind (`sqlite` or `postgres`), and whether model artifacts loaded |
| GET | `/sites` | List monitored sites |
| POST | `/sites/seed` | Upsert the six seed sites from `sample_data/seed_sites.json` |
| POST | `/ingest/weather` | Fetch live Open-Meteo hourly forecasts and upsert snapshots |
| GET | `/snapshots?site_id=...` | Stored snapshots for one site, oldest to newest |
| POST | `/ingest/hazards` | Fetch open NASA EONET v3 events and store distances to each site |
| GET | `/hazards` | Stored hazard events, optionally filtered by `max_distance_km` |
| POST | `/ml/predict` | Score a site window or an explicit hourly window; persists results when `site_id` is given |
| GET | `/predictions` | Stored risk predictions, optionally filtered by `site_id` |

`POST /ml/predict` accepts three forms:

```bash
# Score the current hour for a site from stored snapshots, fetching live if the store is short
curl -X POST localhost:8000/ml/predict -H 'content-type: application/json' \
  -d '{"site_id":"<site uuid>"}'

# Score an explicit hourly window against a site's thresholds and store the result
curl -X POST localhost:8000/ml/predict -H 'content-type: application/json' \
  -d '{"site_id":"<site uuid>","window":[{"observed_at":"2026-12-27T00:00:00Z","wind_gust_kmh":64.0}]}'

# Manual scoring with default thresholds, not stored
curl -X POST localhost:8000/ml/predict -H 'content-type: application/json' \
  -d '{"window":[...]}'
```

The window needs at least 12 hourly rows; 18 rows gives the full 6-hour context used for the pressure-drop features. Rows are sorted by `observed_at`, gaps are filled with empty rows, and anything before the last 18 hours is ignored. Missing feature values are replaced with training medians inside the model; the `features` field in the response reports raw missing values as `null`.

Response fields:

- `pytorch_score`: `P(watch) + P(severe)` from the MLP softmax
- `risk_class`: 0 nominal, 1 watch, 2 severe (from validation-tuned probability cutoffs)
- `confidence`: softmax probability of the selected class
- `probabilities`: `[nominal, watch, severe]`
- `rule_baseline_score`: trailing 12-hour rubric intensity
- `features`: the 20 engineered feature values
- `top_contributing_features`: top 5 gradient x input attributions with direction
- `window_end`, `model_version`, and `id`/`site_id` when stored

### CLI

The CLI uses the same settings and storage as the HTTP service. Run from `apps/ai-service`:

```bash
uv run python -m app.cli seed
uv run python -m app.cli sites
uv run python -m app.cli ingest-weather --hours 48
uv run python -m app.cli ingest-hazards
uv run python -m app.cli snapshots --site "Mundra Port" --limit 12
uv run python -m app.cli hazards --max-distance-km 500
uv run python -m app.cli predict --site "Mundra Port"
uv run python -m app.cli predictions
```

## Phase 2: SOP retrieval (RAG)

The repo ships four synthetic 2-page SOP PDFs in `sample_data/sops/` covering port high wind, fleet flood rerouting, solar heat/dust, and incident communications. They are generated by `sample_data/sops/generate_sample_sops.py`. Every phone number and threshold in them is invented for this repo, not taken from a real operator.

`POST /rag/ingest` takes a multipart PDF plus a workspace slug. It checks the declared MIME type, upload size, page count, and SHA-256 checksum, extracts text page by page with `pypdf`, infers numbered headings, and splits each section into overlapping chunks (default 450 tokens, 60 overlap; whitespace token counts, not the MiniLM tokenizer). Chunks are embedded with `sentence-transformers/all-MiniLM-L6-v2` (384 dims, CPU, lazy singleton) and stored in `sop_documents` and `sop_chunks`. Re-uploading the same bytes to the same workspace returns the existing document with `chunks_created: 0`; the same bytes in another workspace are stored separately.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/rag/ingest` | Upload a PDF (`file`), workspace slug, optional title and chunk overrides |
| GET | `/rag/documents?workspace=...` | List ingested SOPs with chunk and suspicious-chunk counts |
| POST | `/rag/search` | Search a workspace with `mode`: `dense`, `lexical`, or `hybrid` (default) |

Postgres uses a pgvector HNSW cosine index for dense search and a generated `tsvector` with a GIN index for lexical search (`websearch_to_tsquery('english', ...)`, `ts_rank_cd`). Hybrid merges both candidate lists with reciprocal rank fusion (`sum(weight / (k + rank))`, `k=60`). Search responses include document title, page number, heading path, excerpt, per-list ranks, dense/lexical/RRF scores, and `untrusted_context`, which wraps excerpts in `<untrusted_reference>` tags as untrusted reference text. Chunks matching instruction-like patterns are flagged at ingest and search time and get `source_verified: false`; that is a pattern check, not a guarantee. The local SQLite fallback does brute-force cosine in numpy and FTS5 bm25 instead of pgvector and Postgres text search.

The optional cross-encoder reranker (`use_reranker: true`, `cross-encoder/ms-marco-MiniLM-L-6-v2`) stays off by default. It loads a second transformer and measured about 0.45 s per warm query on the dev CPU. Asking for it when no reranker is configured returns 503 instead of silently skipping the step.

Seed and query the sample SOPs after starting the service:

```bash
python3 sample_data/seed_sops.py --api-url http://localhost:8000 --workspace demo
curl -X POST http://localhost:8000/rag/search -H 'content-type: application/json' \
  -d '{"query":"90 km/h","mode":"hybrid","workspace":"demo"}'
```

The first seed call loads the embedding model on the service side, so allow extra time on a cold cache. `experiments/compare_rag.py` runs dense, lexical, and hybrid search across threshold and natural-language queries. Notes from one local Postgres run are in [`experiments/rag_notes.md`](experiments/rag_notes.md): on four synthetic docs (36 chunks), hybrid promoted the exact lexical match for `55 km/h` and `90 km/h` where dense had confused neighboring thresholds, and dense carried plain questions when lexical returned no hits. The notes also describe a real failure mode: one weak lexical hit can outrank a strong dense hit under equal-weight RRF. Treat those results as plumbing checks on a tiny corpus, not retrieval benchmarks.

## Risk model

- **Features**: 20 values from the 18 hourly rows ending at `t` (trailing 12-hour window plus 6 hours of context): gust/wind max and trend, 3h and 12h precipitation, storm codes and convective hours, pressure minimum and 6h drop, heat, visibility, and UTC hour/day-of-year sin/cos.
- **Label**: worst rubric class (`nominal`, `watch`, `severe`) over the next 12 hours (`t+1` to `t+12`), evaluated from each site's thresholds.
- **Data**: 52,554 sampled windows (3-hour stride) across the six seed sites from Open-Meteo's historical forecast archive, 2022-01-01 through 2024-12-31. One chronological split with a 24-hour embargo: 36,786 train / 7,836 validation / 7,836 test. The scaler is fit on the training split only.
- **Model**: CPU MLP `20 -> 64 -> 32 -> 3` with LayerNorm, GELU, dropout 0.1, class-weighted cross entropy, and early stopping on validation loss. The checkpoint is 21.5 KiB and committed under `apps/ai-service/artifacts/`.

Test split numbers (full per-class tables, confusion matrices, and split details are in [`experiments/risk_model_report.md`](experiments/risk_model_report.md)):

| Model | Accuracy | Macro F1 | ROC-AUC (>= watch) |
| --- | ---: | ---: | ---: |
| Rule baseline (trailing 12h rubric) | 0.9086 | 0.5709 | 0.7818 |
| PyTorch MLP (validation-tuned cutoffs) | 0.9208 | 0.6339 | 0.9323 |
| PyTorch MLP (raw argmax) | 0.7906 | 0.4807 | 0.9323 |

Things to keep in mind when reading those numbers:

- Labels are threshold rules over a historical forecast archive, not real incident or outage logs. A high score means the archived forecast crossed the rubric, not that a port or site actually failed.
- The rule baseline is a real benchmark. Storms often last more than 12 hours, so the trailing window already captures part of an event and the baseline gets those windows right. The MLP earns its margin on onset and ending windows.
- Class cutoffs (watch 0.91, severe 0.87) were picked on the validation split by grid search over macro F1. Raw argmax decisions score much lower. Probabilities are not calibrated, and `confidence` is the probability of the chosen class, not a validated disruption probability.
- One split, six sites, three years. There is no walk-forward cross-validation and no held-out site, and severe windows are rare (245 in test), so per-class estimates are noisy.
- 21,768 archived hourly rows have no visibility value (all in Rotterdam). Missing values are imputed with training medians during training and scoring.

Retrain from scratch (the archive download takes a few minutes; CPU training takes about 5 seconds):

```bash
uv run --project apps/ai-service python experiments/fetch_historical_dataset.py
uv run --project apps/ai-service python experiments/train_risk_model.py
```

Raw training JSON lands in `experiments/data/` and stays gitignored. The training script rewrites `apps/ai-service/artifacts/model.pt`, `scaler.json`, and `experiments/risk_model_report.md`.

## Quickstart

Python service, with a local SQLite file when `DATABASE_URL` is empty:

```bash
cd apps/ai-service
uv sync
uv run pytest
uv run uvicorn app.main:app --reload --port 8000
```

The committed artifacts in `apps/ai-service/artifacts/` load on startup, so `/ml/predict` works without retraining. If artifacts are missing, `/health` reports `model_loaded: false` and `/ml/predict` returns 503.

Full stack with Postgres and pgvector in Docker:

```bash
docker compose up --build              # postgres + ai-service
docker compose --profile full up       # adds gateway and the Phase 4 web placeholder
```

Postgres uses `pgvector/pgvector:pg16` and applies `infra/sql/001_init.sql` on first boot. Databases created before workspace-scoped SOP dedupe also need `infra/sql/002_rag_workspace_dedupe.sql` applied once with `psql`. To use a hosted Postgres instead (for example Supabase free tier), set `DATABASE_URL` in `.env` and apply the SQL files once. Postgres store and RAG tests are skipped unless `TEST_DATABASE_URL` is set:

```bash
cd apps/ai-service
TEST_DATABASE_URL=postgresql://user:pass@host:5432/db uv run pytest -q tests/test_postgres_store.py tests/test_postgres_rag.py
```

Node workspace:

```bash
pnpm install
pnpm -r lint
pnpm -r test
pnpm -r build
```

Copy `.env.example` to `.env` and fill in local values. Never commit `.env`.

## Docs

- `AGENTS.md`: working rules, environment constraints, commands
- `DESIGN.md`: design constitution for the operator console (palette, type, motion, banned patterns)
- `experiments/risk_model_report.md`: baseline versus PyTorch metrics, split details, and limitations
- `experiments/rag_notes.md`: dense, lexical, and hybrid retrieval observations from the sample SOPs

## License

MIT, Tasavvufhusen Gori, 2026.
