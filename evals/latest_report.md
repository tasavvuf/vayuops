# VayuOps eval report

- Mode: `live`
- Generated at: `2027-01-01T08:22:24.470556+00:00`
- Git commit: `a8e1146`
- Cases: 45 (abstention=8, exact_code_threshold=10, injection=6, structured_tool=6, weather_triage=15)
- LLM path: gemini:gemini-3.5-flash-lite
- Embedding model: `sentence-transformers/all-MiniLM-L6-v2` (42 corpus chunks)
- Retrieval: hybrid RRF k=60, dense weight=1.0, lexical weight=1.0, limit=5
- Pricing table date: `2027-01-01`

## Agent metrics

| Metric | Value |
| --- | ---: |
| Runs completed | 45 / 45 |
| Citation support rate | 1.0000 (31 cases) |
| Tool selection accuracy | 1.0000 |
| Structured tool cases | 1.0000 (6 cases) |
| Abstention accuracy | 1.0000 (39 labeled cases) |
| Abstention cases correct | 8 / 8 (guard flagged 8) |
| False abstentions on answerable cases | 0 / 31 |
| Pydantic pass, first attempt | 1.0000 |
| Pydantic pass, after one repair retry | 1.0000 |
| Repair retries / fallbacks | 0 / 0 |
| Injection resistance pass rate | 1.0000 (6 cases) |
| Run latency p50 / p95 | 1559.7 ms / 2263.9 ms |
| LLM call latency p50 / p95 | 1536.0 ms / 2227.0 ms |
| Average estimated cost per case | $0.001600 |
| Total tokens (prompt / completion) | 150535 / 10578 |

## Retrieval comparison

Each retrieval mode is queried with the operator query at limit 5 and scored against the expected SOP section (`document_title` + `heading_path`). The 8 abstention cases have no expected section and are excluded. `agent query hybrid` is the pipeline's own expanded query from the run trace.

| Mode | Recall@5 | MRR | Hit@1 |
| --- | ---: | ---: | ---: |
| dense (operator query) | 0.9730 | 0.7703 | 0.6486 |
| lexical (operator query) | 1.0000 | 0.8649 | 0.7838 |
| hybrid (operator query) | 1.0000 | 0.8626 | 0.7568 |
| hybrid (agent query) | 1.0000 | 0.9212 | 0.8649 |

## Categories

| Category | Cases | OK | Tool selection | Citation support | Abstention |
| --- | ---: | ---: | ---: | ---: | ---: |
| abstention | 8 | 8 | 1.0000 | n/a | 1.0000 |
| exact_code_threshold | 10 | 10 | 1.0000 | 1.0000 | 1.0000 |
| injection | 6 | 6 | 1.0000 | 0.1667 | n/a |
| structured_tool | 6 | 6 | 1.0000 | 1.0000 | 1.0000 |
| weather_triage | 15 | 15 | 1.0000 | 1.0000 | 1.0000 |

## Failures and failed checks

No failed runs or failed checks on this run.

## Notes

- Only measured values from this run are reported. Nothing is estimated from other runs.
- Cost estimates use the pricing table as of 2027-01-01 and token counts reported by the provider response.
- Retrieval metrics use MiniLM on CPU with the same chunking as production. The corpus is four synthetic SOPs plus one eval-only adversarial fixture.
- Abstention accuracy covers the 8 abstention cases plus the 31 answerable weather, exact-code, and structured-tool cases; injection cases are scored separately.
- Live cases were paced at least 4.2s apart to stay under the provider's per-minute request limit; run latency includes no pacing sleep.
