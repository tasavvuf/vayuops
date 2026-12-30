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
  web/               Next.js operator console (App Router, Tailwind v4, MapLibre)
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
- [x] Phase 3: LangGraph agent with human-in-the-loop gate, SSE trace stream, gateway JWT auth and roles, budgets, HMAC webhook delivery with idempotency, mock receiver, feedback export, observability
- [x] Phase 4: Next.js dispatch console following `DESIGN.md`

## Phase 4: operator console

`apps/web` is a Next.js App Router console styled to `DESIGN.md` (matte charcoal `#1c1c1c` canvas, `#232323` surfaces, `#2c2c2c` hairlines, `Geist` + `JetBrains Mono` with `tabular-nums`, amber `#e59a3c` accent, oxidized teal `#4ea8a0` nominal, muted crimson `#d15959` severe).

Routes:

| Route | Purpose |
| --- | --- |
| `/` | Live MapLibre GL JS dispatch map (OpenFreeMap dark vector tiles), resizable site inspector, 24h weather strip, PyTorch vs rule baseline bars, and SSE triage trace (`Trace` + `Code Block`) |
| `/queue` | Keyboard-first approval queue (`J`/`K`, `A`/`E`/`R`), Zod-validated JSON edit panel, SOP citation excerpt drawer, and HMAC webhook delivery receipts |
| `/sops` | PDF upload dropzone, indexed documents table, and 3-column Dense vs Lexical vs Hybrid (RRF) comparison playground with local `k`/weight preview sliders |
| `/observability` | Live p50/p95 latency, TTFT, daily/monthly token budget bars, model usage/fallback stats, feedback tag breakdown, risk distribution, and eval report viewer |
| `/onboarding` | 2-step wizard: equirectangular coordinate pad with scoped `Crosshair` + threshold preset, then SOP upload and webhook registration with mock ERP receiver toggle and signed test ping |
| `/login` | Split dispatch sign-in screen beside a single `Radar` WebGL canvas, plus role-scope notes for seeded accounts |

Free React Bits components used, prop constraints, and canvas audit notes live in `DESIGN.md`. Run the web verification suite from the repo root:

```bash
pnpm --filter @vayuops/web typecheck
pnpm --filter @vayuops/web lint
pnpm --filter @vayuops/web test
pnpm --filter @vayuops/web build
```

## Phase 1: ingestion and risk scoring

The AI service stores data in SQLite by default (or Postgres when `DATABASE_URL` is set), seeds six operational sites on startup, ingests live weather forecasts and open NASA EONET v3 hazard events, and scores 12-hour ahead disruption risk with a small PyTorch MLP. The rule baseline is kept beside the model so every prediction reports both scores.

### HTTP endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Service version, store kind (`sqlite` or `postgres`), and whether model artifacts loaded |
| GET | `/sites` | List monitored sites |
| POST | `/sites` | Create a monitored site; duplicate names are rejected case-insensitively |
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

## Phase 3: agent and gateway

Phase 3 adds the stateful triage agent in `apps/ai-service` and the Node/Express gateway in `apps/gateway`. The Python side owns the LangGraph graph, checkpoints, LLM calls, and trace stream, and it never calls external webhooks. The gateway owns login, workspace roles, token budgets, operator decisions, webhook delivery, and feedback export. Keeping external writes in the gateway means a bug in the graph cannot fire an ERP webhook on its own.

### Agent graph

The compiled LangGraph graph runs:

```
gather_context -> score_risk -> retrieve_sops -> draft_action_plan
  -> human_approval_gate (only when a mutating action is proposed)
  -> finalize_execution
```

- `gather_context` loads the site, stored weather snapshots, and hazard context for the site. `score_risk` compares the PyTorch score with the rule baseline. `retrieve_sops` runs hybrid retrieval inside the workspace. `draft_action_plan` asks the LLM for a structured plan: severity, summary, proposed actions, citation chunk ids, and uncertainty notes.
- LLM responses are validated with Pydantic schemas and get one repair retry. Gemini is the primary provider and OpenAI is the optional fallback. Each call records model, prompt and completion tokens, estimated cost, TTFT, and total latency, and emits trace events. Without `GEMINI_API_KEY` or `OPENAI_API_KEY`, ingestion, risk, and RAG endpoints still work, but triage runs fail with a model configuration error.
- Citations are kept only when they match retrieved chunks. If the best dense retrieval score is below the abstention threshold, mutating actions are withheld and the final payload records the missing SOP evidence.
- Any plan with a `mutating` action pauses at `human_approval_gate` through LangGraph `interrupt()`. Read-only plans skip the gate and finish as `auto_completed`. The gate accepts `approve`, `edit`, or `reject`; an edited plan is validated again and its citations are filtered again.
- State is checkpointed per thread: Postgres saver when `DATABASE_URL` is set, SQLite otherwise, and in memory for tests. `LANGGRAPH_STRICT_MSGPACK` stays `true`.
- `POST /agent/runs/stream` and `POST /agent/runs/{thread_id}/resume` stream `event: trace` frames followed by one `event: done` frame. `GET /agent/runs/{thread_id}` returns the checkpointed snapshot; the gateway uses it when a client disconnects mid-stream.

### Gateway

Every `/api` route except `POST /api/auth/login` and the mock receiver requires a bearer token. Auth middleware reloads the user row on each request, so a role change or deleted account applies on the next call. Request bodies and query strings are validated with Zod. Errors use `{error, detail?, issues?}` with stable error codes.

| Role | What it can do |
| --- | --- |
| `viewer` | Read sites, hazards, weather, predictions, SOPs, runs, deliveries, mock receiver events, and the observability summary; search SOPs |
| `operator` | Viewer actions plus create monitored sites, trigger triage runs, ingest hazards and weather, score risk, upload SOPs, and approve, edit, or reject runs |
| `admin` | Operator actions plus manage workspace budgets and users, manage webhook endpoints, seed sites, and export feedback |

Routes mounted under `/api`:

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| POST | `/auth/login` | public | Email and password login, returns a JWT and user |
| GET | `/auth/me` | viewer | Current user from the token plus current database row |
| GET | `/sites`, `/hazards`, `/weather?site_id=`, `/predictions` | viewer | Read-side proxy to the AI service |
| GET | `/sops`, POST `/sops/search` | viewer | List SOPs and run workspace-scoped hybrid search |
| POST | `/sops` | operator | Stream a multipart PDF upload to the AI service; workspace comes from the token |
| POST | `/hazards/ingest`, `/weather/ingest`, `/risk/predict` | operator | Trigger ingestion or risk scoring |
| POST | `/sites` | operator | Create a monitored site through the AI service |
| POST | `/sites/seed` | admin | Seed the six sample sites in the AI service |
| POST | `/runs` | operator | Check budget, create a run row, open the agent stream, and relay SSE |
| GET | `/runs`, `/runs/:id`, `/runs/:id/deliveries` | viewer | List runs, read full run state, list webhook deliveries |
| POST | `/runs/:id/decision` | operator | Resume an awaiting run with `approve`, `edit`, or `reject` |
| GET/PATCH | `/admin/workspace` | admin | Read or update name, daily and monthly token budgets |
| GET/POST/PATCH/DELETE | `/admin/users`, `/admin/users/:id` | admin | Manage users in the workspace |
| GET/POST/PATCH/DELETE | `/admin/webhook-endpoints`, `/admin/webhook-endpoints/:id` | admin | Manage endpoints and signing secrets |
| POST | `/admin/webhook-endpoints/:id/test` | admin | Send one signed `webhook.test` delivery to the endpoint and return the result |
| GET | `/admin/feedback/export` | admin | Download unexported feedback as JSONL and mark it exported |
| POST | `/mock-erp-webhook` | HMAC | Local webhook receiver, verified against active endpoint secrets |
| GET | `/mock-erp-webhook/events` | viewer | Verified mock receiver events for the workspace |
| GET | `/observability/summary` | viewer | Budget, run, token, latency, feedback, and delivery aggregates |

### Run lifecycle

`POST /api/runs` checks the workspace daily and monthly token budgets first; over budget returns 429 `budget_exceeded` with the current usage. It verifies the site through the AI service, inserts an `agent_runs` row, and calls the agent stream. Trace frames are relayed as SSE with comment heartbeats. If a client disconnects mid-stream, the gateway reads the agent snapshot: an interrupted run is saved as `awaiting_approval`, and a run still marked `running` is saved as `failed`. An upstream rejection before streaming becomes a JSON error response instead of an empty SSE stream.

`POST /api/runs/:id/decision` requires the run to be `awaiting_approval`. `edit` requires an `edited_payload` and is rejected when empty; `approve` and `reject` must not include one. The gateway forwards the decision to the Python agent, streams the resumed run, stores the final payload, token counts, cost, latency, and status (`approved`, `edited`, `rejected`, or `failed`), writes an `operator_feedback` row, and settles webhook deliveries. While a decision stream is open, a second decision for the same run gets 409 `decision_in_progress`. That claim is held in memory, so running more than one gateway replica needs a shared lock. For an edit, the feedback row stores `{edited, diff}` where the diff lists added or removed actions, citations, and uncertainty notes plus changed summary, severity, confidence, or notes.

Feedback export returns one JSON object per line with the decision, reason tag, `draft` (the reviewed interrupt payload, recovered from trace events after a terminal run clears `pending_interrupt`), `final` payload, and edited payload record. Exported rows are marked so a second export returns only newer feedback. `evals/` is where those JSONL files go.

### Webhook delivery

Only approved mutating actions are delivered. The gateway picks an active site-bound endpoint first, then a workspace default endpoint with `site_id = null`. Secrets are encrypted at rest with AES-256-GCM derived from `WEBHOOK_SIGNING_MASTER_KEY`; the admin API returns `has_secret` but never the secret or ciphertext.

Each delivery body is inserted before sending with a unique `idempotency_key = sha256(run_id:action_index:action_type)`. A repeated settle or retry reuses the stored body and skips rows already marked `delivered`. Requests carry:

- `X-VayuOps-Timestamp`: Unix seconds when the body was signed
- `X-VayuOps-Idempotency-Key`: the delivery key
- `X-VayuOps-Signature`: `sha256=` plus hex HMAC-SHA256 of `<timestamp>.<raw body>` using the endpoint secret

Network errors, timeouts, 408, 425, 429, and 5xx responses are retried with bounded exponential backoff (`WEBHOOK_MAX_ATTEMPTS` defaults to 3, base and cap set by `WEBHOOK_BACKOFF_BASE_MS` and `WEBHOOK_BACKOFF_MAX_MS`). Other 4xx responses fail without retry. Delivery rows keep attempts, status (`pending`, `delivered`, `failed`, `retrying`), response code, last latency, and last error. See `packages/shared-types/src/index.ts` for the request and response shapes.

`POST /api/mock-erp-webhook` is a local stand-in for an ERP endpoint. It reads the raw body before JSON parsing so it can verify the signature against active endpoint secrets. Valid JSON with a matching signature returns 200 and is stored with `signature_valid: true`; a bad or missing signature returns 401 and is stored with `signature_valid: false` and no workspace, so it does not appear in any workspace event list. It exists for local demos and tests, not as a production endpoint.

### Running Phase 3 locally

Copy `.env.example` to `.env` at the repo root and set at least one LLM key, `JWT_SECRET`, and `WEBHOOK_SIGNING_MASTER_KEY`. Both services read that root `.env`; shell environment variables win. `JWT_SECRET` and `WEBHOOK_SIGNING_MASTER_KEY` are required when `NODE_ENV=production`, and placeholder `replace-with...` values are rejected.

```bash
pnpm install
pnpm --filter @vayuops/gateway seed     # creates workspace `default` and three demo users

# terminal 1: AI service (from apps/ai-service, after uv sync)
uv run uvicorn app.main:app --reload --port 8000

# terminal 2: gateway (from repo root)
pnpm --filter @vayuops/gateway dev
```

The seed script is idempotent. It prints the generated password once when it creates users; reruns leave existing users and passwords alone. Set `DEV_SEED_PASSWORD` to pick the password yourself, or set `SEED_WEBHOOK_URL` (for example `http://localhost:8080/api/mock-erp-webhook`) and `SEED_WEBHOOK_SECRET` to create a demo endpoint that points at the mock receiver. In production mode `DEV_SEED_PASSWORD` is required. The script prints the generated password once and stores only its hash.

Login and run a triage with the printed operator credentials:

```bash
TOKEN=$(curl -s localhost:8080/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"operator@vayuops.local","password":"<printed-password>"}' | jq -r .token)

curl -N -X POST localhost:8080/api/runs \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"site_id":"<site-uuid-from-GET-/api/sites>","query":"Check gust risk for the night shift"}'

curl -N -X POST localhost:8080/api/runs/<run-id>/decision \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"decision":"approve","reason_tag":"good","notes":"Approved for the night shift"}'
```

When the drafted plan includes a mutating action, the first stream ends with `event: done` carrying status `awaiting_approval` and the interrupt payload with the proposed actions. The decision stream ends with status `approved`, the final payload, and any webhook deliveries. If no endpoint resolves for the workspace, `deliveries` is an empty list.

Gateway tests run against temporary SQLite databases and cover HMAC signing, secret encryption, idempotency, budgets, SSE relay and disconnect reconciliation, approvals and feedback export, mock receiver verification, and observability. The Postgres gateway path was checked manually against a local PostgreSQL 18 cluster using the migration files (the pgvector-specific lines in `001_init.sql` were skipped on that machine because pgvector was not installed); automated Postgres gateway tests are not in CI yet. Agent tests stub the LLM and never call live providers.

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
docker compose --profile full up       # adds gateway and the Next.js console
```

Postgres uses `pgvector/pgvector:pg16` and applies `infra/sql/001_init.sql` and `infra/sql/003_gateway_phase3.sql` on first boot. Databases created before workspace-scoped SOP dedupe also need `infra/sql/002_rag_workspace_dedupe.sql` applied once with `psql`; databases created before Phase 3 need `003_gateway_phase3.sql`. The gateway service in compose runs with `NODE_ENV=production`, so set real `JWT_SECRET` and `WEBHOOK_SIGNING_MASTER_KEY` values in the root `.env` before starting the `full` profile; the placeholder values are rejected at boot. Seed the demo users inside the compose network with `docker compose --profile full run --rm gateway node apps/gateway/dist/scripts/seed.js` (set `DEV_SEED_PASSWORD` in `.env` first). To use a hosted Postgres instead (for example Supabase free tier), set `DATABASE_URL` in `.env` and apply the SQL files once. Postgres store and RAG tests are skipped unless `TEST_DATABASE_URL` is set:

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

Copy `.env.example` to `.env` at the repo root and fill in local values. Never commit `.env`.

## Docs

- `AGENTS.md`: working rules, environment constraints, commands
- `DESIGN.md`: design constitution for the operator console (palette, type, motion, banned patterns)
- `packages/shared-types/src/index.ts`: snake_case wire contracts shared by the gateway, console, and docs
- `experiments/risk_model_report.md`: baseline versus PyTorch metrics, split details, and limitations
- `experiments/rag_notes.md`: dense, lexical, and hybrid retrieval observations from the sample SOPs

## License

MIT, Tasavvufhusen Gori, 2026.
