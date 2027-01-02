# VayuOps agent guide

VayuOps is an extreme-weather and satellite-disruption operations agent for ports, container yards, energy corridors, and solar sites. The name comes from *vayu* (wind) plus operations. It watches weather forecasts and natural-hazard feeds, scores operational risk, retrieves the right SOP steps, drafts a response, and only delivers webhooks after a human operator approves the action.

## What lives where

| Path | Role |
| --- | --- |
| `apps/web` | Next.js operator console (Phase 4) |
| `apps/gateway` | Node.js + Express + TypeScript API gateway: auth, approvals, webhook delivery, AI proxy (Phase 3) |
| `apps/ai-service` | Python FastAPI service: ingestion, NumPy risk inference (exported PyTorch MLP), hybrid pgvector RAG, LangGraph agent |
| `packages/shared-types` | TypeScript contracts shared by web and gateway |
| `infra/sql` | Postgres + pgvector schema |
| `experiments` | Training scripts, metrics, and the risk model report |
| `sample_data` | Seed sites and fixture payloads |
| `evals` | Regression sets exported from operator feedback |

## Environment and hard constraints

- Dev machine: Manjaro Linux x86_64, zsh, ThinkPad T470p, about 7.5 GiB RAM, Intel i7-7820HQ. Treat ML as CPU-only.
- Never run local 7B/8B LLMs. Train the small risk model with CPU PyTorch, export it to `model.json` for NumPy runtime inference, use hosted Gemini `gemini-embedding-001` for embeddings (384 dims, normalized client-side), and call hosted LLM APIs (Gemini primary, OpenAI optional fallback) through environment variables. `torch` and `sentence-transformers` live in the optional `train` extra; the runtime must import neither.
- Local development can point `DATABASE_URL` at a hosted Postgres + pgvector instance (for example Supabase free tier) so the laptop does not carry a database server. A `docker-compose.yml` stays in the repo for reviewers and self-hosting.
- No secrets in the repo. `.env` files, tokens, and keys stay local. Check `.gitignore` and `git diff --cached` before every commit.
- The AI service falls back to a local SQLite file when `DATABASE_URL` is unset so ingestion and prediction still run on a laptop without Docker.

## Permanent Workflow Rules (verbatim)

1. **Atomic Git & Push Cadence**: Commit and `git push` after every single small meaningful update (one schema file, one endpoint, one helper, one UI component, one bug fix, one doc section). Never wait until the end of a phase to dump one giant commit. Never create empty or fake commits. Use short, lowercase, natural commit messages written like a real developer (examples: `add pgvector tables for sop chunks`, `wire open-meteo hourly fetch and unit tests`, `fix rrf score when keyword rank is missing`). Keep commits focused and inspect `git diff --cached` before each commit.
2. **Human Writing Style for ALL Docs, READMEs, PR Notes & Comments**: Write plainly, directly, and pragmatically like an engineer explaining their own system to another engineer. Never use AI filler words (`delve`, `elevate`, `seamless`, `robust`, `cutting-edge`, `comprehensive`, `leverage`, `empower`, `unlock`, `harness`, `revolutionize`, `streamline`, `game-changer`, `tapestry`). No emoji spam, no hype adjectives, no exaggerated claims, and no fake metrics. When a trade-off or constraint drove a decision (like skipping local LLMs on an 8GB laptop or splitting read/write tools), say so plainly.
3. **GitHub Management via `gh`**: You own repo hygiene. Keep the GitHub description, homepage URL, topics, MIT LICENSE, GitHub Actions CI, and milestone/release notes updated via `gh repo edit` and `gh release create` as features ship. Open real GitHub issues only if helpful for tracking phases, and close them with commit references as you finish them.
4. **UI Skills & Anti-Slop Rules**: Before writing any frontend code, check and invoke ALL UI/design skills and rules available in your environment. Save the exact design constitution below into `DESIGN.md` and obey it on every screen.
5. **No Silent Failures**: Write unit tests for critical logic (RRF fusion, HMAC webhook signing, idempotency, Pydantic schemas, PyTorch feature prep). Verify builds/tests pass before pushing milestones.

## Design constitution

Read `DESIGN.md` before touching anything under `apps/web`. It fixes the palette, type, motion, and the list of banned visual patterns.

## Local commands

```bash
# Python service
cd apps/ai-service
uv sync
uv run pytest
uv run uvicorn app.main:app --reload --port 8000

# Node workspace (needs pnpm via corepack enable)
pnpm install
pnpm -r lint
pnpm -r test
pnpm -r build

# Gateway: demo workspace and users, then the API server
pnpm --filter @vayuops/gateway seed
pnpm --filter @vayuops/gateway dev
```

Both services read the repo-root `.env`; shell environment variables take precedence. The gateway seed script prints a generated password once when `DEV_SEED_PASSWORD` is unset and stores only the hash.

## Working agreements

- The rule baseline is a real benchmark, not a strawman. If the PyTorch model only ties it, say so in `experiments/risk_model_report.md`.
- Labels come from threshold rules applied to historical forecast archives, not from private incident logs. Do not describe them as real incident outcomes.
- Keep the model checkpoint small enough to commit (the tabular MLP is well under 1 MB). Large checkpoints and raw training dumps stay out of git.
- The agent graph in `apps/ai-service` never performs external writes. Approved mutating actions become webhooks only in the gateway, after signature, budget, and idempotency checks.
- For git commits, stage specific paths, inspect `git diff --cached --stat`, then commit and push.
