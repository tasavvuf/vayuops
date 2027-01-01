# Contributing

Small, focused changes are easier to review and easier to revert. Keep commits atomic and commit messages lowercase and direct, for example `fix rrf score when keyword rank is missing`.

## Local setup

You need Python 3.12 with `uv`, Node 22+ with pnpm (`corepack enable`), and optionally Docker for Postgres + pgvector.

```bash
cp .env.example .env
cd apps/ai-service && uv sync
cd ../.. && pnpm install
```

Never commit `.env`, API keys, or generated databases. `.gitignore` covers `.env*` except `.env.example`, local SQLite files, model caches, and `experiments/data/`.

## Checks before opening a PR

```bash
# Python service
cd apps/ai-service
uv run ruff check .
uv run pytest -q
cd ../..

# Node workspace
pnpm -r lint
pnpm -r test
pnpm -r build

# Eval wiring (no API keys, no tokens)
uv run --project apps/ai-service python evals/run_eval.py --deterministic --no-write
```

Run only the web app when that is all you touched:

```bash
pnpm --filter @vayuops/web typecheck
pnpm --filter @vayuops/web lint
pnpm --filter @vayuops/web test
pnpm --filter @vayuops/web build
```

Do not put live LLM calls in CI or in default test runs. Agent tests stub the model client. If you change prompts, retrieval, or guards, run the live eval locally with your own key and update `evals/latest_report.*` only when you have a real run to record:

```bash
LLM_PRIMARY_MODEL=gemini-3.5-flash-lite \
  uv run --project apps/ai-service python evals/run_eval.py --live --pace-seconds 4.2
```

## Writing

- Docs, comments, PR notes, and commit messages use plain engineer prose. No marketing adjectives, no emoji, no filler words such as "seamless", "robust", "comprehensive", or "leverage".
- When a constraint drove a design choice (CPU-only ML, hosted LLM APIs, splitting read and write tools across services), state the constraint plainly.
- Use measured numbers only. If a metric comes from a small fixture set, say so next to the number.

## Code notes

- Wire contracts use snake_case and live in `packages/shared-types/src/index.ts`. Update the shared types when a gateway or AI-service response shape changes.
- Database changes go in a new numbered file under `infra/sql/`. Do not edit `001_init.sql` for existing deployments; add a migration and keep `001` working for fresh databases.
- The AI service keeps the risk model checkpoint small enough to commit (`apps/ai-service/artifacts/model.pt`). Large weights, raw datasets, and Hugging Face caches stay out of git.
- The agent graph never performs outbound webhook calls. Approved mutating actions are delivered by `apps/gateway` after auth, budget, idempotency, and signing checks.
- PyTorch stays CPU-only through the pinned wheel index in `apps/ai-service/pyproject.toml`.
- Frontend work follows `DESIGN.md`. Read it before changing anything under `apps/web`.

## Adding eval cases

Append one JSON object per line to `evals/golden_cases.jsonl` with a unique `id`. Run deterministic mode first; it should pass wiring checks without paid tokens. If you change the shared weather profiles or fixture SOPs, rerun the live eval and note the model and date in `evals/latest_report.md`.

## Security

If you find a vulnerability, avoid opening a public issue with exploit details. Open a minimal issue asking for a private channel or contact the maintainer through GitHub.
