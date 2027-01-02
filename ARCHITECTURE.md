# Architecture

VayuOps splits the work between two runtimes on purpose. The Python service owns model calls, embeddings, PDF parsing, and the LangGraph state machine. The Node gateway owns auth, workspace roles, token budgets, operator decisions, and outbound webhooks. The agent can propose an action; it cannot deliver one.

## System map

```mermaid
flowchart LR
  Web["apps/web<br/>Next.js console"]
  Gateway["apps/gateway<br/>Express + TypeScript"]
  AI["apps/ai-service<br/>FastAPI"]
  Graph["LangGraph agent"]
  Risk["NumPy inference<br/>(exported PyTorch MLP)"]
  RAG["Hybrid retrieval<br/>Gemini embeddings + pgvector / FTS"]
  DB[("Postgres 16 + pgvector")]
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

Both services use Postgres when `DATABASE_URL` is set. Without it, each falls back to its own local SQLite file: `apps/ai-service/data/vayuops.db` (plus a checkpoint file) and `apps/gateway/data/gateway.sqlite`. The SQLite mode exists so the services run on a laptop without Docker; phase 3 additions expect Postgres for full parity, and Postgres-only tests are skipped unless `TEST_DATABASE_URL` is set.

## Request path

1. The operator signs in at `/login`; the gateway returns a JWT and the browser stores it under `vayuops.token`.
2. `POST /api/runs` checks the workspace daily and monthly token budgets, creates an `agent_runs` row, and opens an SSE stream to the AI service at `POST /agent/runs/stream`.
3. The gateway relays trace frames with comment heartbeats. The final `done` frame carries either `auto_completed` or `awaiting_approval` with the interrupt payload.
4. An operator approves, edits, or rejects an awaiting run from `/queue`. The gateway posts the decision to `/agent/runs/{thread_id}/resume`, relays the resumed stream, writes an `operator_feedback` row, and settles webhook deliveries for approved mutating actions.
5. If the browser disconnects mid-stream, the gateway reads the checkpointed snapshot from `GET /agent/runs/{thread_id}` and reconciles the run row instead of leaving it `running` forever.

The web console only talks to the gateway. The gateway proxies read routes (sites, hazards, weather, predictions, SOPs) and keeps ops routes (budgets, users, webhook endpoints, feedback export, mock receiver) local. Wire shapes live in `packages/shared-types/src/index.ts` and use snake_case.

## Agent state machine

```mermaid
flowchart TD
  Start((START)) --> Gather[gather_context]
  Gather --> Score[score_risk]
  Score --> Retrieve[retrieve_sops]
  Retrieve --> Draft[draft_action_plan]
  Draft -->|"mutating action or approval policy"| Gate[human_approval_gate]
  Draft -->|"read-only plan"| Final[finalize_execution]
  Gate --> Final
  Final --> End((END))
```

- `gather_context` loads site metadata, stored weather snapshots, and nearby hazard events. `score_risk` compares the PyTorch-trained MLP score (served from the NumPy export `model.json`) with the rule baseline. `retrieve_sops` runs hybrid retrieval for the workspace. `draft_action_plan` asks the LLM for an `ActionPlanDraft` with severity, summary, actions, citation chunk ids, and uncertainty notes, validating through Pydantic with one repair retry.
- Guards run after the draft is parsed:
  - Citations are kept only when their `chunk_id` exists in the retrieved candidates.
  - If the workspace has no SOP evidence, or if the best dense score is under `AGENT_ABSTENTION_MIN_DENSE_SCORE` (0.69 for `gemini-embedding-001`, recalibrated from 0.40 under MiniLM) and the best lexical hit covers less than `AGENT_ABSTENTION_MIN_LEXICAL_COVERAGE` (0.30) of query tokens, the run marks `insufficient_sop_evidence`, drops all citations, and withholds mutating actions. Read-only actions such as `notify` or `log` stay.
  - If any retrieved chunk has `source_verified=false` or injection flags, citations pointing at those chunks are dropped and all mutating actions are withheld. The final payload records `withheld_mutating_actions` and the guard reason in the trace.
- `route_after_draft` sends the run to `human_approval_gate` when `requires_human_approval` is true. That is any plan with a `mutating` action, or any workspace policy that forces review. Read-only plans skip the gate and finish as `auto_completed`.
- `human_approval_gate` is a dynamic `interrupt()`. On resume, the node re-runs from the top with the resume payload; it validates the decision (`approve`, `edit`, `reject`), re-validates an edited payload, re-filters citations, and returns state updates. It does not perform side effects.
- `finalize_execution` sets the disposition (`auto_completed`, `approved`, `edited`, `rejected`), selects `approved_actions`, collects delivery metadata, and emits the `final` event. Approved mutating actions become webhook rows only in the gateway.

The agent never calls customer webhooks. Keeping outbound writes out of the Python graph means a prompt bug, a hallucinated action, or a bad resume cannot fire an external request without going through the gateway's auth, budget, idempotency, and signing code.

## Checkpointer notes (Psycopg 3)

`apps/ai-service/app/agent/checkpointer.py` selects the saver at startup:

- Postgres: `AsyncPostgresSaver` on a Psycopg 3 `AsyncConnectionPool` with `autocommit=True`, `row_factory=dict_row`, and `prepare_threshold=0`. Those settings are required by the saver's migrations and queries. The DSN is normalized from `postgres://` to `postgresql://` because hosted providers often hand out the former. `saver.setup()` runs migrations on boot.
- Local: `AsyncSqliteSaver` on `apps/ai-service/data/checkpoints.sqlite` unless `CHECKPOINT_DB_PATH` overrides it.
- Serialization: `JsonPlusSerializer(pickle_fallback=False, allowed_msgpack_modules=None)` when `LANGGRAPH_STRICT_MSGPACK=true`. Passing the serializer explicitly matters because `Settings` loads `.env` after process start, so relying on the environment variable being set before import is fragile. With strict mode on, graph state must be plain JSON types (dicts, lists, strings, numbers, booleans, null); a `datetime`, `Path`, or custom object stored in state fails to serialize.
- In-memory checkpoints are only for tests. They are never selected by the service.

The graph state keys are defined in `AgentGraphState` in `apps/ai-service/app/agent/graph.py`. `trace_events` uses `operator.add` so node traces append across the interrupt boundary.

## Hybrid retrieval and RRF

SOP PDFs are parsed page by page, split along numbered headings, and chunked into overlapping whitespace-token windows (default 450 tokens, 60 overlap). Chunks are stored with heading path, page number, chunk index, and a SHA-256 document checksum scoped to the workspace. `gemini-embedding-001` produces 384-dim embeddings through the Gemini API by default (`RETRIEVAL_DOCUMENT` for chunks, `RETRIEVAL_QUERY` for search), normalized in the client before storage or query. The legacy local `all-MiniLM-L6-v2` backend remains selectable with `RAG_EMBEDDING_PROVIDER=minilm` and the optional `train` extra. Keeping transformers out of the runtime avoids loading hundreds of MB into the 512 MB Render free instance.

Two candidate lists are fetched per query:

- Dense: pgvector cosine distance over the HNSW index (or brute-force cosine in SQLite/numpy), default 20 candidates.
- Lexical: Postgres `websearch_to_tsquery('english', ...)` with `ts_rank_cd` over a generated `tsvector` column and GIN index (or SQLite FTS5 bm25), default 20 candidates.

They are fused with reciprocal rank fusion:

```text
rrf_score(chunk) = sum over lists of weight_list / (k + rank_list)
```

Ranks start at 1. A chunk absent from a list adds nothing for that list; it is not treated as rank 0. Defaults are `k=60` and equal weights (`1.0` dense, `1.0` lexical). Ties break in this order: higher fused score, presence in both lists, better single rank, then `chunk_id` so equal inputs produce the same order. `RAG_RRF_K`, `RAG_DENSE_WEIGHT`, `RAG_LEXICAL_WEIGHT`, and `RAG_CANDIDATE_LIMIT` control the behavior.

Two consequences worth remembering:

- RRF compares positions, not raw scores. A retriever that returns a single weak match gets the same top weight as a retriever with many strong matches. That is why `experiments/rag_notes.md` records a scope paragraph outranking a better dense hit on one query.
- Fused scores are small (roughly 0.016 for one list, 0.033 for the top of both lists at `k=60`). They are ranking scores, not confidence percentages, and the UI does not display them as such.

The opt-in cross-encoder reranker (`use_reranker: true`) runs over the fused pool before trimming to `limit`. It requires the `train` extra, is off by default because it loads a second transformer and took roughly 0.45 s per warm query on the dev CPU. Requesting it without a configured reranker returns 503 instead of silently skipping the step.

The agent query differs from the raw operator query. When the operator supplied a question, `build_rag_query` uses that question plus the trigger reason and leaves out site names, site type, and risk labels; the eval run showed that boilerplate diluted both dense and lexical matches. Without an operator question it builds a short query from the site name, type, hazards, and rule baseline. The live eval reports retrieval quality for both the operator query and the agent-built query.

## Webhook signing and verification

Secrets are stored encrypted at rest with AES-256-GCM. The key is derived from `WEBHOOK_SIGNING_MASTER_KEY` (32 bytes); the stored value is `v1.<iv>.<tag>.<ciphertext>` in base64url. The admin API returns `has_secret` and never returns the secret or ciphertext.

Each delivery body is inserted before sending with

```text
idempotency_key = sha256(run_id + ":" + action_index + ":" + action_type)
```

A repeated settle or retry reuses the stored body and skips rows already marked `delivered`. The request carries:

- `X-VayuOps-Timestamp`: Unix seconds when the body was signed
- `X-VayuOps-Idempotency-Key`: the delivery key
- `X-VayuOps-Signature`: `sha256=<hex hmac-sha256>`

The signed string is `<timestamp>.<raw body>`. The gateway computes it in `apps/gateway/src/services/webhook-crypto.ts`:

```ts
export function signWebhook(secret: string, timestamp: string, body: string): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return `sha256=${digest}`;
}
```

A receiver in Python needs the raw request body bytes, not a re-serialized JSON object:

```python
import hmac
from hashlib import sha256

def verify_vayuops_signature(
    secret: str,
    timestamp: str,
    raw_body: bytes,
    signature: str,
    *,
    max_skew_seconds: int = 300,
    now_seconds: int | None = None,
) -> bool:
    if not timestamp.isdigit() or not signature.startswith("sha256="):
        return False
    if now_seconds is not None and abs(now_seconds - int(timestamp)) > max_skew_seconds:
        return False
    signed = timestamp.encode("utf-8") + b"." + raw_body
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), signed, sha256).hexdigest()
    return hmac.compare_digest(expected, signature.lower())
```

The mock receiver verifies the HMAC against active endpoint secrets and records both valid and invalid attempts, but it does not reject stale timestamps. A production receiver should add the timestamp skew check shown above. Retries use bounded exponential backoff for network errors, timeouts, 408, 425, 429, and 5xx; other 4xx responses fail without retry. `WEBHOOK_MAX_ATTEMPTS` defaults to 3.

## RBAC matrix

Auth middleware reloads the user row on every request, so a role change or deleted account takes effect on the next call. Request bodies and query strings are validated with Zod. Errors use `{error, detail?, issues?}` with stable codes.

| Capability | viewer | operator | admin |
| --- | :---: | :---: | :---: |
| Read sites, hazards, weather, predictions, SOPs, runs, deliveries, mock events, observability | yes | yes | yes |
| Search SOPs | yes | yes | yes |
| Create sites, trigger runs, ingest hazards/weather, score risk, upload SOPs | no | yes | yes |
| Approve, edit, or reject awaiting runs | no | yes | yes |
| Read workspace budget | no | no | yes |
| Update workspace budget | no | no | yes |
| Manage users | no | no | yes |
| Seed sample sites | no | no | yes |
| Manage webhook endpoints and send test pings | no | no | yes |
| Export operator feedback as JSONL | no | no | yes |

`POST /api/auth/login` is public. The mock receiver (`POST /api/mock-erp-webhook`) is unauthenticated by design and checks the HMAC signature instead; its event list requires a viewer token.

## Data model

`infra/sql/001_init.sql` creates the base schema:

- `workspaces`, `users` (`viewer` | `operator` | `admin`)
- `monitored_sites` with coordinates, risk thresholds JSONB, webhook URL, encrypted secret
- `hazard_events` with unique `(source, external_id)`
- `weather_snapshots` (hourly weather rows per site)
- `risk_predictions` storing the PyTorch-trained MLP score, rule baseline score, features, and model version
- `sop_documents` and `sop_chunks` with `embedding vector(384)`, HNSW cosine index, generated `tsvector` GIN index, heading path, page number, chunk index
- `agent_runs` with thread id, status, model, token counts, cost, latency, proposed actions, citations, trace events
- `webhook_deliveries` with unique idempotency key, signature, attempts, response code
- `operator_feedback` with decision, reason tag, edited payload, export flag

`infra/sql/002_rag_workspace_dedupe.sql` is a migration for databases created before workspace-scoped SOP checksums. `infra/sql/003_gateway_phase3.sql` adds gateway tables (workspace budgets, webhook endpoints, mock receiver events, feedback export columns). Fresh databases apply `001` then `003`.

## Related docs

- `README.md`: setup, results, and trade-offs
- `DEPLOYMENT.md`: Vercel, Render, and Docker Compose setup
- `evals/README.md`: eval runner and latest report
- `experiments/risk_model_report.md` and `experiments/rag_notes.md`: raw experiment notes
- `DESIGN.md`: UI constitution and component ledger
