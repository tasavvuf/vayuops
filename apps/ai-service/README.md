# ai-service

Python FastAPI service for VayuOps. Owns data ingestion, the PyTorch disruption risk model, hybrid SOP retrieval, and the LangGraph agent runtime.

## Run locally

```bash
cd apps/ai-service
uv sync
uv run pytest
uv run uvicorn app.main:app --reload --port 8000
```

With no `DATABASE_URL`, the service stores Phase 1 rows in a local SQLite file under `apps/ai-service/data/`. Set `DATABASE_URL=postgresql://...` to use Postgres with the schema in `infra/sql/001_init.sql`.

`torch` is pinned to the CPU wheel index in `pyproject.toml` so `uv sync` does not pull CUDA libraries onto the 8GB dev laptop.
