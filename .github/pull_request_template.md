## What changed

<!-- One or two plain sentences. Link an issue if there is one. -->

## Why

<!-- The constraint or bug that drove this. -->

## Checks

- [ ] `cd apps/ai-service && uv run ruff check . && uv run pytest -q`
- [ ] `pnpm -r lint && pnpm -r test && pnpm -r build`
- [ ] `uv run --project apps/ai-service python evals/run_eval.py --deterministic --no-write`
- [ ] No secrets, `.env` files, or API keys in the diff
- [ ] Docs updated if behavior, flags, or routes changed

## Notes

<!-- Trade-offs, follow-ups, or things you did not test. -->
