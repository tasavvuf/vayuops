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
experiments/         Training scripts, artifacts, and the risk model report
sample_data/         Seed sites and fixture data
evals/               Regression cases exported from operator feedback
```

## Status

- [x] Phase 0: repo scaffold, Postgres + pgvector schema, compose file, CI, design rules
- [ ] Phase 1: Open-Meteo and NASA EONET v3 ingestion, seed sites, PyTorch risk model, FastAPI endpoints (in progress)
- [ ] Phase 2: gateway auth, approvals, HMAC webhook delivery, idempotency
- [ ] Phase 3: SOP ingestion, hybrid pgvector RAG, LangGraph agent with human-in-the-loop
- [ ] Phase 4: Next.js dispatch console following `DESIGN.md`

## Quickstart (current Phase 1 slice)

Python service, with a local SQLite file when `DATABASE_URL` is empty:

```bash
cd apps/ai-service
uv sync
uv run pytest
uv run uvicorn app.main:app --reload --port 8000
```

Full stack with Postgres and pgvector in Docker:

```bash
docker compose up --build              # postgres + ai-service
docker compose --profile full up       # adds gateway and the Phase 4 web placeholder
```

Postgres uses `pgvector/pgvector:pg16` and applies `infra/sql/001_init.sql` on first boot. To use a hosted Postgres instead (for example Supabase free tier), set `DATABASE_URL` in `.env` and apply the SQL file once with `psql`.

Node workspace:

```bash
pnpm install
pnpm -r lint
pnpm -r test
```

Copy `.env.example` to `.env` and fill in local values. Never commit `.env`.

## Docs

- `AGENTS.md`: working rules, environment constraints, commands
- `DESIGN.md`: design constitution for the operator console (palette, type, motion, banned patterns)
- `experiments/risk_model_report.md`: baseline versus PyTorch metrics and limitations (Phase 1)

## License

MIT, Tasavvufhusen Gori, 2026.
