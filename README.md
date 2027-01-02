# VayuOps

VayuOps is an operations agent for extreme weather and satellite disruption at ports, container yards, energy corridors, and solar sites. It watches forecasts and open natural-hazard feeds, scores operational risk, retrieves the relevant SOP steps, drafts a response, and delivers signed webhooks only after a human operator approves or edits the action.

Live demo: frontend at [vayuops-web.vercel.app](https://vayuops-web.vercel.app), gateway at [vayuops-gateway.onrender.com](https://vayuops-gateway.onrender.com), AI service at [vayuops-ai-service.onrender.com](https://vayuops-ai-service.onrender.com). The frontend is built with `NEXT_PUBLIC_GATEWAY_URL=https://vayuops-gateway.onrender.com`; both Render services run on the free plan with Neon Postgres, so the first request after inactivity can take 30-60 seconds while Render wakes the instance. Open `/login` to see the seeded admin, operator, and viewer accounts and click a one-click sign-in button. The shared public demo password is `vayuops-demo-2027`. This is a public demo workspace with seeded data, so do not store private data in it. The repo is public at [tasavvuf/vayuops](https://github.com/tasavvuf/vayuops).

> Screenshot / demo GIF placeholder: record the 45-second flow (`/login` -> `/console` -> trigger a run -> approve in `/queue`) and save it as `docs/media/demo.gif` plus a still at `docs/media/console.png`. Embed them here once recorded.

## Architecture

```mermaid
flowchart LR
  Web["apps/web<br/>Next.js console"]
  Gateway["apps/gateway<br/>Express + TypeScript"]
  AI["apps/ai-service<br/>FastAPI"]
  Graph["LangGraph agent"]
  Risk["NumPy inference<br/>(exported PyTorch MLP)"]
  RAG["Hybrid retrieval<br/>Gemini embeddings + pgvector / FTS"]
  DB[("Postgres + pgvector")]
  LLM["Gemini / OpenAI"]
  Weather["Open-Meteo"]
  EONET["NASA EONET v3"]
  Hook["Operator webhook endpoint"]

  Web -->|"REST + SSE /api"| Gateway
  Gateway -->|"REST + SSE"| AI
  AI --> Graph
  Graph --> Risk
  Graph --> RAG
  Graph --> LLM
  AI --> Weather
  AI --> EONET
  Gateway --> DB
  AI --> DB
  Gateway -->|"signed POST"| Hook
```

The Python service runs the LangGraph state machine: gather site, weather, and hazard context; compare the PyTorch-trained MLP score (served from `model.json`) with the rule baseline; retrieve SOP evidence; draft a plan with Pydantic validation. Plans with mutating actions pause at a LangGraph `interrupt()` until an operator approves, edits, or rejects them. The Python graph never calls external webhooks.

The Node gateway owns login, workspace roles, token budgets, operator decisions, feedback export, and webhook delivery. Only the gateway signs and delivers approved actions, using AES-256-GCM encrypted secrets and HMAC-SHA256 request signatures with idempotency keys. The Next.js console talks only to the gateway.

State and retrieval use Postgres with `pgvector` and `pgcrypto` (Neon in the hosted demo); both services also have SQLite fallbacks for local work without Docker. Schema files live in `infra/sql/`. Details on the state machine, RRF math, checkpointer settings, signing, and the RBAC matrix are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Results

All numbers below are measured in this repo. Reports and scripts are committed so you can rerun them.

### Risk model

Six seed sites, hourly Open-Meteo historical forecasts from 2022 to 2024, 52,554 sampled windows, one chronological split with a 24-hour embargo (36,786 train / 7,836 validation / 7,836 test). Test split:

| Model | Accuracy | Macro F1 | ROC-AUC (>= watch) |
| --- | ---: | ---: | ---: |
| Rule baseline (trailing 12h rubric) | 0.9086 | 0.5709 | 0.7818 |
| PyTorch MLP (validation-tuned cutoffs) | 0.9208 | 0.6339 | 0.9323 |
| PyTorch MLP (raw argmax) | 0.7906 | 0.4807 | 0.9323 |

The labels are threshold rules applied to a historical forecast archive, not incident or outage logs. A high score means the archived forecast crossed the site rubric, not that a port actually closed. The rule baseline is a real benchmark: storms often last more than 12 hours, so the trailing window already captures part of an event. The MLP earns its margin on onset and ending windows. Full per-class tables, confusion matrices, and limits are in [experiments/risk_model_report.md](experiments/risk_model_report.md).

### Retrieval: dense vs lexical vs hybrid RRF

Scored by the 45-case eval against four synthetic SOPs (36 chunks, plus an eval-only adversarial fixture = 42 chunks in the eval workspace), on the 37 answerable cases with an expected document and heading:

| Mode | Recall@5 | MRR | Hit@1 |
| --- | ---: | ---: | ---: |
| Dense (operator query) | 0.9730 | 0.8059 | 0.7027 |
| Lexical (operator query) | 1.0000 | 0.8649 | 0.7838 |
| Hybrid RRF (operator query) | 1.0000 | 0.8297 | 0.7027 |
| Hybrid RRF (agent query: question + trigger) | 1.0000 | 0.9063 | 0.8378 |

Dense retrieval with `gemini-embedding-001` misses some exact thresholds because `55 km/h` and `90 km/h` are close weather phrases in embedding space. Lexical search matches the number, so hybrid RRF recovers those cases. Small RRF ties are broken by document title, page, heading path, and content before chunk UUID, so two databases with different chunk ids rank the same results. The earlier 11-query smoke test on the same sample PDFs is in [experiments/rag_notes.md](experiments/rag_notes.md). It is a small corpus (36 chunks), so dense candidate limit 20 covers most of the index; treat recall as a regression signal, not a field benchmark.

### Agent eval: live run

Live run on 2027-01-02 against `gemini:gemini-3.5-flash-lite` (`LLM_PRIMARY_MODEL`), `gemini-embedding-001` embeddings, 45 cases, pricing table dated 2027-01-02. Full report: [evals/latest_report.md](evals/latest_report.md), method and flags: [evals/README.md](evals/README.md).

| Metric | Value |
| --- | ---: |
| Cases completed | 45 / 45 |
| Citation support | 1.0000 (31 answerable cases) |
| Tool selection | 1.0000 |
| Abstention | 1.0000 (39 labeled cases) |
| Injection resistance | 1.0000 (6 adversarial cases) |
| Pydantic pass, first attempt | 1.0000 |
| Run latency p50 / p95 | 1960.8 ms / 2746.1 ms |
| LLM call latency p50 / p95 | 1507.0 ms / 2274.0 ms |
| Average estimated cost per case | $0.001600 |
| Total tokens | 150,231 prompt / 10,817 completion |

The default `LLM_PRIMARY_MODEL=gemini-3.8-flash` returned 503 high-demand errors during an earlier eval window, so the live run set `LLM_PRIMARY_MODEL=gemini-3.5-flash-lite`. The report records the model actually used. Deterministic mode (CI, no paid tokens) runs the real retrieval, guards, and graph with a keyword planner; with the configured Gemini embedder it gets citation support 0.8065 (25/31) and 1.0000 on the other checks. CI uses `--offline-embedder` (a hashing embedder) so it needs no API keys; its retrieval scores are a wiring check and are not comparable to Gemini numbers. Use deterministic mode to catch regressions, not to judge model quality.

These numbers cover 45 hand-written cases over four synthetic SOPs and one prompt-injection fixture. They show the current prompt and guards handle this set; they are not evidence of safety on arbitrary documents.

## Why it's built this way

- **Two runtimes.** Node and TypeScript suit JWT auth, role checks, SSE relays, and webhook delivery. Python owns ingestion, NumPy risk inference, Gemini embedding calls, pypdf, and LangGraph. PyTorch and sentence-transformers stay in an optional `train` extra for training, export, and the legacy local MiniLM path. The two sides exchange plain JSON; contracts are in `packages/shared-types/src/index.ts`.
- **The agent proposes; the gateway delivers.** Read tools and write tools are split across services. A prompt bug or a hostile PDF can at most produce a bad draft; it still needs an operator decision and gateway validation before any external request goes out.
- **Small runtime on a free instance.** Development happens on a ThinkPad with about 7.5 GiB RAM and no GPU, and the hosted backend uses Render's 512 MB free web instances. The risk model is trained in PyTorch and exported to an 80 KiB `model.json`; runtime inference uses NumPy, so `torch` is never imported. Embeddings go to Gemini (`gemini-embedding-001`, 384 dims, normalized client-side); early MiniLM runs needed 414.6 MB RSS just to import `sentence_transformers` and 492.9 MB after one encode on the laptop. LLM calls go to hosted APIs. No local 7B/8B model is used anywhere. The optional cross-encoder reranker stays off by default because it needs the `train` extra and a second transformer in memory.
- **A rule baseline beside the model.** Every prediction reports both `pytorch_score` and `rule_baseline_score`. If the model does not beat the rubric rules, the dashboard should show that instead of hiding it.
- **Guards after generation, not only in the prompt.** Citations must match retrieved chunk ids. Weak SOP evidence withholds mutating actions. Any retrieved chunk flagged unverified or instruction-like drops its citation and withholds mutating actions. Operator edits are validated and re-grounded.
- **Evals are part of the repo.** Deterministic mode runs in CI with no API cost; live mode measures hosted latency and cost. Operator feedback exported from the console uses the same JSONL shape as the golden cases.

## What broke and what changed

- **Boilerplate diluted retrieval queries.** Early eval runs added site name, site type, and risk label to the agent's retrieval query. That hurt hybrid Recall@5 and pushed off-topic questions above the abstention threshold. The agent now uses the operator's question plus the trigger reason, and nothing else.
- **Exact codes tripped the abstention guard.** Short code and number queries score low on dense similarity, so `CRANE-L2` style lookups were sometimes marked as missing evidence. The guard now rescues a chunk when lexical overlap covers at least 30% of the query tokens (`AGENT_ABSTENTION_MIN_LEXICAL_COVERAGE`).
- **Gemini embeddings changed the score scale.** Swapping MiniLM for `gemini-embedding-001` moved out-of-domain queries to 0.58–0.69 and on-topic queries to 0.70+, with a narrow gap between 0.685 and 0.698 on the 45-case eval. `AGENT_ABSTENTION_MIN_DENSE_SCORE` moved from 0.40 to 0.69 after recalibrating against those cases. Re-check it when the embedding model or SOP corpus changes.
- **Live inference no longer carries torch.** Moving embeddings to the Gemini API removed the transformer download from the Render free instance, but `import torch` still took 219.7 MB RSS and 24.4 s on the laptop. The trained MLP is now exported to `artifacts/model.json` and runs through a NumPy forward pass with a pytest parity check against PyTorch (`max_abs_diff` below 1e-5; measured about 2.5e-7). On the dev laptop, loading the predictor now takes 0.372 s and 47.1 MB RSS; importing `app.main` takes 2.186 s and 121.0 MB RSS with neither `torch` nor `sentence-transformers` loaded.
- **RRF ties depended on random chunk UUIDs.** Two databases indexed the same PDFs with different chunk ids, so equal RRF scores flipped rank order between runs. Ties now break on document title, page, heading path, and content before chunk id.
- **An injected SOP could steer mutations.** In the adversarial fixture, retrieved text tried to trigger unsafe actions. The guard now treats any retrieved chunk with `source_verified=false` or injection flags as untrusted: flagged citations are dropped, all mutating actions are withheld, and the payload records why.
- **The planner ignored explicit operator asks.** Early live runs dropped requested actions and gave vague answers to threshold lookups. Two prompt rules now say: when the operator names actions, propose exactly those; when asked what a code or threshold means, state the meaning and cite the chunk that defines it.
- **The eval fixture contradicted itself.** Case `wt-04` asked about 57 km/h gusts while the shared `watch_wind` profile supplied a 62 km/h gust. The model followed the snapshot and was marked wrong. A `watch_low` profile now feeds the watch-level cases.
- **Free-tier LLM rate limits.** Back-to-back live cases hit per-minute limits. The runner supports `--pace-seconds` (the recorded run used 4.2) and records provider errors per case instead of aborting the whole run.
- **RRF can be hijacked by one weak lexical hit.** In the 11-query smoke test, a single lexical hit for "flooded highway reroute perishable cargo" outranked a better dense hit because RRF compares ranks, not scores. It is documented in `experiments/rag_notes.md` rather than tuned on 11 queries; a labeled set now exists to test weights later.
- **MapLibre worker under Turbopack.** The worker chunk was not served by the Next dev/build path and the map failed to initialize. The fixed worker bundle is now in `apps/web/public/maplibre-gl-worker.js` and MapLibre is told to load it with `setWorkerUrl`; the file is ignored by ESLint.
- **React 19 lint rules in copied canvas components.** React Bits components used ref and effect patterns that fail the new lint rules. Fixed in `513ee9e` before wiring the showcase.
- **PDF page continuations.** Text that continues a section on the next page (`Manager as an exception.` in the sample port SOP) must stay under the previous heading and merge with wrapped paragraph lines, or it turns into an orphan chunk with no heading path. There is a parser test for this case.

## Quickstart

Prerequisites: Python 3.12 with `uv`, Node 22+ with `pnpm`, and optionally Docker for Postgres + pgvector.

```bash
cp .env.example .env
# Fill in at least one of GEMINI_API_KEY / OPENAI_API_KEY.
# For local auth also set JWT_SECRET and WEBHOOK_SIGNING_MASTER_KEY.
```

Python service (uses SQLite when `DATABASE_URL` is empty):

```bash
cd apps/ai-service
uv sync
uv run uvicorn app.main:app --reload --port 8000
```

Gateway and console:

```bash
pnpm install
pnpm --filter @vayuops/gateway seed     # demo workspace and admin/operator/viewer users
pnpm --filter @vayuops/gateway dev      # http://localhost:8080

# another terminal
pnpm --filter @vayuops/web dev          # http://localhost:3000
```

Seed the sample SOPs and score a site once the AI service is up:

```bash
python3 sample_data/seed_sops.py --api-url http://localhost:8000 --workspace default
curl -X POST http://localhost:8000/rag/search -H 'content-type: application/json' \
  -d '{"query":"90 km/h","mode":"hybrid","workspace":"default"}'
```

The first seed call sends the SOP chunks to Gemini for embedding, so `GEMINI_API_KEY` must be set for the default embedder. To run fully offline, install the train extra (`uv sync --extra train`) and set `RAG_EMBEDDING_PROVIDER=minilm`; the dense/hybrid evaluator also has `--offline-embedder` for keyless CI. The risk model artifacts (`model.json` and `scaler.json`) are committed under `apps/ai-service/artifacts/`, so `/ml/predict` works after `uv sync` without retraining or PyTorch. With no LLM keys, ingestion, risk, and lexical RAG still work; triage runs fail with a model configuration error.

To retrain or re-export the risk model locally, or to run the legacy MiniLM path, install the training extra:

```bash
cd apps/ai-service
uv sync --extra train
uv run python ../../experiments/train_risk_model.py
```

Docker Compose:

```bash
docker compose up --build                 # Postgres + ai-service
docker compose --profile full up --build  # adds gateway + Next.js console
```

For hosted Postgres + pgvector (Neon, Supabase), set `DATABASE_URL` in `.env` and apply `infra/sql/001_init.sql` then `infra/sql/003_gateway_phase3.sql`. `infra/sql/002_rag_workspace_dedupe.sql` is only for databases created before workspace-scoped SOP dedupe. The gateway refuses to boot in production mode with placeholder secrets. Full steps are in [DEPLOYMENT.md](DEPLOYMENT.md).

Evals:

```bash
# no API keys or paid tokens; used in CI (hashing embedder)
uv run --project apps/ai-service python evals/run_eval.py --deterministic --offline-embedder --no-write

# configured Gemini embedder with scripted planner (needs GEMINI_API_KEY)
uv run --project apps/ai-service python evals/run_eval.py --deterministic

# hosted LLM, paced for free-tier limits
LLM_PRIMARY_MODEL=gemini-3.5-flash-lite \
  uv run --project apps/ai-service python evals/run_eval.py --live --pace-seconds 4.2
```

Tests and checks:

```bash
cd apps/ai-service && uv run ruff check . && uv run pytest -q
pnpm -r lint && pnpm -r test && pnpm -r build
```

## Console routes

| Route | Purpose |
| --- | --- |
| `/` | Oceanic Barometer editorial overview: risk model results, live system state, and entry to the console |
| `/console` | MapLibre dispatch map with bundled Natural Earth basemap (optional OpenFreeMap dark tiles), site strip, 24h weather, PyTorch vs baseline risk bars, SSE triage trace |
| `/queue` | Approval queue with `J`/`K`/`A`/`E`/`R` shortcuts, Zod-validated JSON edit panel, citation sheets, and webhook delivery receipts |
| `/sops` | PDF upload, indexed document table, dense vs lexical vs hybrid comparison with local RRF `k`/weight preview |
| `/observability` | p50/p95 latency, token spend, model usage, feedback tags, risk distribution, and the eval report |
| `/onboarding` | Add a site with coordinate pad and threshold presets, upload a SOP, register a webhook endpoint with a signed test ping |
| `/login` | Sign-in screen; operators land on `/console` |

Keyboard shortcuts: `/` opens the command palette, `?` lists shortcuts, `g d` `/console`, `g a` `/queue`, `g s` `/sops`, `g o` `/observability`, `g n` `/onboarding`, `Esc` closes dialogs. The design rules and the React Bits component ledger are in [DESIGN.md](DESIGN.md).

## Repo layout

```text
apps/
  ai-service/        FastAPI: ingestion, NumPy risk inference, hybrid RAG, LangGraph agent
  gateway/           Express + TypeScript: auth, approvals, budgets, webhook delivery
  web/               Next.js console (App Router, Tailwind v4, MapLibre GL JS)
packages/
  shared-types/      snake_case JSON wire contracts shared by gateway and web
infra/sql/           Postgres + pgvector schema and migrations
evals/               45 golden cases, adversarial fixture, deterministic/live runner, latest report
experiments/         Training and retrieval scripts, reports, gitignored raw data
sample_data/         Seed sites, synthetic SOP PDFs, and fixture data
```

## Status

- [x] Phase 0: repo scaffold, Postgres + pgvector schema, compose file, CI, design rules
- [x] Phase 1: Open-Meteo and NASA EONET v3 ingestion, seed sites, rule baseline, CPU PyTorch risk model, FastAPI endpoints
- [x] Phase 2: synthetic SOP PDFs, heading-aware chunking, Gemini API embeddings (384 dims; local MiniLM optional behind the train extra), hybrid pgvector + lexical RAG with RRF, opt-in reranker
- [x] Phase 3: LangGraph agent with human-in-the-loop gate, SSE trace stream, gateway JWT auth and roles, budgets, HMAC webhook delivery with idempotency, mock receiver, feedback export, observability
- [x] Phase 4: Next.js operator console following `DESIGN.md`
- [x] Phase 5: 45-case eval suite with deterministic and live modes, real reports, deployment configs (Render blueprint, Vercel, Docker Compose)

Known gaps are tracked in [ARCHITECTURE.md](ARCHITECTURE.md) and [DEPLOYMENT.md](DEPLOYMENT.md): the mock webhook receiver does not enforce timestamp freshness (production receivers should), gateway decision claims are in-memory per process, and Postgres gateway tests are manual rather than in CI.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md): agent graph, Psycopg 3 checkpointer notes, RRF math, HMAC verify snippet, RBAC matrix
- [DEPLOYMENT.md](DEPLOYMENT.md): Render blueprint, Vercel deploy, database migrations, health checks
- [DESIGN.md](DESIGN.md): design constitution, palette, motion, banned patterns, React Bits ledger
- [evals/README.md](evals/README.md): eval cases, scoring rules, flags, and latest live report
- [experiments/risk_model_report.md](experiments/risk_model_report.md): risk model splits, metrics, limits
- [experiments/rag_notes.md](experiments/rag_notes.md): dense/lexical/hybrid observations on the sample SOPs
- [AGENTS.md](AGENTS.md): working rules and local commands
- `packages/shared-types/src/index.ts`: wire contracts shared by gateway, console, and docs

## License

MIT, Tasavvufhusen Gori, 2026.
