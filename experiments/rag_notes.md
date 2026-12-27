# RAG retrieval notes

## What was run

- Four synthetic SOP PDFs from `sample_data/sops/` ingested into workspace `demo` on local Postgres 16 with pgvector. Total: 36 chunks (9, 10, 10, 7 across the four docs), default chunk size 450 tokens and 60 token overlap.
- Embeddings: `sentence-transformers/all-MiniLM-L6-v2` (384 dims), CPU only, on the dev ThinkPad (i7-7820HQ, no GPU).
- Retrieval: 20 dense candidates via cosine distance, 20 lexical candidates via `websearch_to_tsquery('english', ...)` and `ts_rank_cd`, RRF fusion with `k=60` and equal weights, final limit 3.
- Script: `experiments/compare_rag.py`. The full JSON response for every query was written to `experiments/data/rag_compare.json` (gitignored, not committed). This was one run on 2026-12-27 with 11 hand-picked queries.

This is a sanity check, not a benchmark. There are four short documents, no human relevance labels, and the expected answers are the ones we wrote into the synthetic SOPs. The reranker is left out of the main comparison because it is opt-in and off by default.

Section abbreviations used below:

- Port: Port High Wind Operations SOP
- Fleet: Fleet Flood Rerouting and Staging SOP
- Solar: Solar Plant Heat and Dust Response SOP
- Comms: Incident Communications and Escalation SOP

## Top-1 results

| Query | Dense top 1 | Lexical top 1 | Hybrid top 1 |
| --- | --- | --- | --- |
| `CRANE-L2` | Port 2.2 CRANE-L2 | Port 2.2 CRANE-L2 | Port 2.2 CRANE-L2 |
| `55 km/h` | Port 2.2 CRANE-L2 | Port 2.1 Watch level | Port 2.1 Watch level |
| `90 km/h` | Port 2.2 CRANE-L2 | Port 2.3 CRANE-L3 | Port 2.3 CRANE-L3 |
| `150 mm underpass` | Fleet 2. Flood trigger thresholds | Fleet 2. Flood trigger thresholds | Fleet 2. Flood trigger thresholds |
| `FLOOD-R2A inland bypass` | Fleet 3.1 Reroute codes | Fleet 3.1 Reroute codes | Fleet 3.1 Reroute codes |
| `DERATE-H2` | Solar 2. Heat derating thresholds | Solar 2. Heat derating thresholds | Solar 2. Heat derating thresholds |
| `What gust triggers CRANE-L2 suspension?` | Port 2.2 CRANE-L2 | no hits | Port 2.2 CRANE-L2 |
| `when is manager sign-off required for external alerts?` | Comms 4. Manager sign-off versus auto-notify | Comms 4.2 Manager sign-off required | Comms 4.2 Manager sign-off required |
| `when should solar modules not be washed?` | Solar 1. Purpose and scope | Solar 1. Purpose and scope | Solar 1. Purpose and scope |
| `what should drivers do if they cannot reach a staging depot?` | Fleet 4. Depot staging and perishable cargo | Fleet 4. Depot staging and perishable cargo | Fleet 4. Depot staging and perishable cargo |
| `flooded highway reroute perishable cargo` | Fleet 2. Flood trigger thresholds | Fleet 1. Purpose and scope | Fleet 1. Purpose and scope |

## What worked as expected

Exact codes and single threshold phrases (`CRANE-L2`, `FLOOD-R2A inland bypass`, `DERATE-H2`, `150 mm underpass`) returned the right section on both dense and lexical search. Hybrid kept the same top 1 and returned a mix of dense-only, lexical-only, and reciprocal ranks depending on how many lexical hits existed.

Number queries showed why the lexical side is there. Dense embeddings treat `55 km/h` and `90 km/h` as similar weather numbers and pulled the CRANE-L2 suspension section first in both cases, even though 90 km/h is the CRANE-L3 closure threshold and 55 km/h is the Wind Watch gust threshold. Lexical search matched the section containing the exact number. RRF then moved the lexical winner to the top:

- `90 km/h`: hybrid returned Port 2.3 CRANE-L3 with dense rank 4 and lexical rank 1.
- `55 km/h`: hybrid returned Port 2.1 Watch level with dense rank 3 and lexical rank 1.

Natural-language questions mostly rely on dense retrieval. `What gust triggers CRANE-L2 suspension?` produced zero lexical hits because `websearch_to_tsquery` builds an AND query (`'gust' & 'trigger' & 'crane-l2' ...`) and no chunk contains all of those stems together. Dense found the right section, and hybrid fell back to the dense ranking.

## Failure modes to keep in mind

- **A short lexical list can hijack RRF.** For `flooded highway reroute perishable cargo`, lexical returned exactly one hit: Fleet 1. Purpose and scope. Dense ranked that chunk 7th and put Fleet 2. Flood trigger thresholds first. With equal weights, lexical rank 1 gets `1 / (60 + 1)`, the same contribution as dense rank 1, so hybrid promoted the scope section to top 1. RRF compares positions, not scores, and a retriever that returns one weak match gets the same top weight as a retriever that returns many strong matches. Fixes to test once there is a labeled query set: lower lexical weight, a minimum lexical score, or rerank the fused list. For now the behavior is documented rather than tuned on 11 queries.
- **Question phrasing is not lexical search's strength.** `when is manager sign-off required for external alerts?` gave lexical one hit (the right subsection), while dense surfaced the parent section and subsection. Hybrid combined both. Stop-word-only queries return no citations in lexical mode without error, which is fine, but callers should not treat an empty lexical list as "no SOP applies".
- **Top 1 can be the scope paragraph.** For `when should solar modules not be washed?`, both dense and lexical put Solar 1. Purpose and scope first. The generic scope text mentions module washing, while the actual washdown restriction is in 4. Thermal washdown scheduling (dense rank 2). This is a small-corpus problem too: 20 of 36 chunks are in the dense candidate pool, and MiniLM scores short generic sentences well.
- **RRF scores are tiny and close.** With `k=60`, scores range around 0.016 (one list only) to 0.033 (top of both lists). Do not display them as confidence or percentages.

## Latency and memory

Measured on the same laptop against local Postgres; timings exclude network latency:

| Operation | Observed |
| --- | --- |
| First embedder load from local cache | about 9.2 s (`all-MiniLM-L6-v2`, 384 dims, CPU) |
| First dense query in a fresh Python process | 12.3 s including import and model load |
| Warm dense query | 8.8 to 11.2 ms |
| Lexical query | 0.3 to 2.7 ms |
| Warm hybrid query | 10.6 to 13.6 ms |
| First opt-in reranker request | 23.1 s including model download/load (reported load 22.5 s) |
| Warm reranker request (limit 3, fused pool of roughly 20 candidates) | 0.44 to 0.46 s |

After both MiniLM and the cross-encoder (`cross-encoder/ms-marco-MiniLM-L-6-v2`) loaded, the uvicorn child process was about 800 MB RSS. The embedder-only footprint was not measured separately. Reranking adds a second transformer and about half a second per request on CPU, which is why `use_reranker` stays off by default. In spot checks it did not always change the top 1; for `90 km/h crane closure` it widened the gap between the right CRANE-L3 section (score 7.68) and the rest, and for the manager sign-off question it placed the two 4.2 subsection chunks first (6.76 and 4.56). Two queries are not an evaluation.

## Limits of these notes

- Only four synthetic 2-page SOPs and 36 chunks. A dense candidate limit of 20 covers more than half the corpus, so recall is artificially easy.
- One embedding model, one RRF setting (`k=60`, weights 1.0/1.0), no weight sweep, no labeled relevance judgments, and no Recall@k or MRR numbers yet.
- Chunk sizes use whitespace-delimited token counts, not the MiniLM tokenizer count. Long real SOPs may chunk differently.
- Lexical search uses the `english` text search configuration. It handled the sample codes and units, including `CRANE-L2` and `55 km/h`, but real PDFs with other languages or unusual part numbers may need a different configuration.
- The sample SOPs are synthetic fixtures written for this repo, not real port or plant procedures.

The next useful step is a small labeled query set in `evals/` with the right chunk ids per query, then compare dense, lexical, hybrid, and reranked hybrid on Recall@5 and MRR. Until then, treat the comparison above as a smoke test of plumbing and ranking behavior.
