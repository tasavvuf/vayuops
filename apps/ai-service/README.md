# ai-service

Python FastAPI service for VayuOps. Owns data ingestion, the PyTorch disruption risk model, hybrid SOP retrieval, and the LangGraph agent runtime.

## Run locally

```bash
cd apps/ai-service
uv sync
uv run pytest
uv run uvicorn app.main:app --reload --port 8000
```

With no `DATABASE_URL`, the service stores rows in a local SQLite file under `apps/ai-service/data/`. Set `DATABASE_URL=postgresql://...` to use Postgres with the schema in `infra/sql/001_init.sql`. If you created the database before workspace-scoped SOP deduplication landed, apply `infra/sql/002_rag_workspace_dedupe.sql` once on top of it.

The service runs risk inference from `artifacts/model.json` and `artifacts/scaler.json` on startup (override with `MODEL_DIR`). Both files are committed, so `POST /ml/predict` works right after `uv sync` without PyTorch. `artifacts/model.pt` is the training checkpoint; `experiments/export_risk_model.py` converts it to `model.json`, and a pytest parity check guards the NumPy forward pass against PyTorch (`max_abs_diff` below 1e-5). Interactive API docs are at `http://localhost:8000/docs`.

Runtime dependencies do not include `torch` or `sentence-transformers`, which keeps the Render free instance under 512 MB. Install the optional training extra when you need training, export, the legacy MiniLM embedder, or the cross-encoder reranker:

```bash
cd apps/ai-service
uv sync --extra train
```

`torch` is pinned to the CPU wheel index in `pyproject.toml` so the train extra does not pull CUDA libraries onto the dev laptop. Measured on the dev laptop after the split, loading the predictor takes 0.372 s and 47.1 MB RSS; importing `app.main` takes 2.186 s and 121.0 MB RSS with neither `torch` nor `sentence-transformers` imported.

## SOP retrieval (RAG)

From the repo root, with the service already running, upload PDFs with `multipart/form-data`. Each upload is scoped by workspace slug (default `default`):

```bash
# Upload one PDF with optional title and chunk overrides
curl -X POST http://localhost:8000/rag/ingest \
  -F "file=@sample_data/sops/port_high_wind_sop.pdf;type=application/pdf" \
  -F "workspace=default"

# Or upload all four synthetic sample SOPs
python3 sample_data/seed_sops.py --api-url http://localhost:8000 --workspace default

# List documents in a workspace
curl "http://localhost:8000/rag/documents?workspace=default"

# Search dense, lexical, or hybrid (default)
curl -X POST http://localhost:8000/rag/search \
  -H "content-type: application/json" \
  -d '{"query":"90 km/h","mode":"hybrid","workspace":"default","limit":5}'
```

Ingest checks the declared MIME type (`application/pdf`), enforces `RAG_MAX_UPLOAD_MB` and `RAG_MAX_PDF_PAGES`, extracts text page by page, and splits it on numbered headings into overlapping chunks. It stores heading path, page number, chunk index, and SHA-256 checksum. Re-uploading the same bytes to the same workspace returns the existing document with `deduplicated: true` and creates no new chunks; the same bytes in another workspace are stored separately.

- **Dense search** embeds the query with Gemini `gemini-embedding-001` at 384 dimensions by default (`RAG_EMBEDDING_PROVIDER=gemini`, `RAG_EMBEDDING_MODEL=gemini-embedding-001`, `RAG_EMBEDDING_DIMENSION=384`) and orders by pgvector cosine distance. Ingest uses `task_type=RETRIEVAL_DOCUMENT`; searches use `task_type=RETRIEVAL_QUERY`. Returned vectors are normalized client-side before storing or querying, with retries and backoff on 429/5xx responses. Responses are cached in-process (`RAG_EMBEDDING_CACHE_SIZE`, default 256). This needs `GEMINI_API_KEY`; the service imports no local model for embeddings. The legacy local backend stays selectable with `RAG_EMBEDDING_PROVIDER=minilm` after `uv sync --extra train`; it uses `sentence-transformers/all-MiniLM-L6-v2` and caches weights under `RAG_EMBEDDING_CACHE_DIR` (default `apps/ai-service/data/huggingface`).
- **Lexical search** uses Postgres full-text search (`websearch_to_tsquery('english', ...)` and `ts_rank_cd`). On SQLite it falls back to FTS5 with bm25 ranking. Queries with only stop words return no hits without raising.
- **Hybrid search** runs both candidate lists and fuses them with reciprocal rank fusion, `sum(weight / (k + rank))`, default `k=60` and equal weights. Each citation reports `dense_rank`, `lexical_rank`, `rrf_score`, and whichever raw scores exist. If no lexical hit matches, dense candidates still come back. RRF ties break on document title, page, heading path, and content before chunk id, so results do not depend on random database UUIDs.
- **Reranker**: `use_reranker: true` runs the opt-in cross-encoder `cross-encoder/ms-marco-MiniLM-L-6-v2` over the fused candidates before trimming to `limit`. It requires the `train` extra, is off by default because it loads a second transformer and adds roughly half a second per query on the dev CPU, and returns 503 when requested without a configured reranker.
- **Untrusted text**: every search response includes `untrusted_context`, which wraps each excerpt in `<untrusted_reference ...>` tags with its citation attributes and a reminder that the text came from an uploaded PDF. Chunks that match instruction-like patterns are flagged at ingest (`suspicious_instruction`) and at search time (`injection_flags`), and get `source_verified: false`. Flagging is pattern based; it does not prove a document is safe.

Chunk size, overlap, candidate limit, RRF weights, upload limits, embedding provider/model, and the legacy cache path are set through the `RAG_*` variables in `.env.example`. `experiments/compare_rag.py` runs the same service against the sample SOPs and prints dense/lexical/hybrid results side by side.

Postgres store and retrieval tests are skipped unless `TEST_DATABASE_URL` is set:

```bash
TEST_DATABASE_URL=postgresql://user:pass@host:5432/db uv run pytest -q tests/test_postgres_store.py tests/test_postgres_rag.py
```
