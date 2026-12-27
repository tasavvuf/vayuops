#!/usr/bin/env python3
"""Compare dense, lexical, and hybrid retrieval on the four sample SOP PDFs.

Uses the real all-MiniLM-L6-v2 embedder and whichever store Settings resolves:
Postgres + pgvector when DATABASE_URL is set, otherwise the local SQLite file.
Ingestion is idempotent per workspace because documents deduplicate by SHA-256.

    uv run --project apps/ai-service python experiments/compare_rag.py

Add ``--json-output experiments/data/rag_compare.json`` to save full responses
(that path is gitignored).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "apps" / "ai-service"))

from app.config import Settings  # noqa: E402
from app.rag.embeddings import get_embedder  # noqa: E402
from app.rag.service import RagService  # noqa: E402
from app.store import create_store  # noqa: E402

SOP_DIR = REPO_ROOT / "sample_data" / "sops"

QUERIES: tuple[str, ...] = (
    "CRANE-L2",
    "55 km/h",
    "90 km/h",
    "150 mm underpass",
    "FLOOD-R2A inland bypass",
    "DERATE-H2",
    "What gust triggers CRANE-L2 suspension?",
    "when is manager sign-off required for external alerts?",
    "when should solar modules not be washed?",
    "what should drivers do if they cannot reach a staging depot?",
    "flooded highway reroute perishable cargo",
)
MODES = ("dense", "lexical", "hybrid")


def _ingest(service: RagService, workspace: str) -> list[dict[str, Any]]:
    documents: list[dict[str, Any]] = []
    for pdf in sorted(SOP_DIR.glob("*.pdf")):
        started = time.perf_counter()
        result = service.ingest_pdf(
            workspace_slug=workspace,
            filename=pdf.name,
            content_type="application/pdf",
            data=pdf.read_bytes(),
        )
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        document = result["document"]
        state = (
            "already ingested"
            if result["deduplicated"]
            else f"{result['chunks_created']} chunks"
        )
        print(
            f"ingest {pdf.name}: {document['title']} ({state}, "
            f"{document['chunk_count']} total, {elapsed_ms:.0f} ms)"
        )
        documents.append(
            {
                "filename": pdf.name,
                "title": document["title"],
                "page_count": document["page_count"],
                "chunk_count": document["chunk_count"],
                "deduplicated": result["deduplicated"],
            }
        )
    return documents


def _print_hits(citations: list[dict[str, Any]]) -> None:
    if not citations:
        print("    (no hits)")
        return
    for position, citation in enumerate(citations, start=1):
        dense_rank = citation["dense_rank"]
        lexical_rank = citation["lexical_rank"]
        rrf = citation["rrf_score"]
        ranks = (
            f"d={dense_rank if dense_rank is not None else '-'} "
            f"l={lexical_rank if lexical_rank is not None else '-'}"
        )
        if rrf is not None:
            ranks += f" rrf={rrf:.4f}"
        print(
            f"    {position}. [{citation['document_title']}] p{citation['page_num']} "
            f"{citation['heading_path']} ({ranks})"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workspace", default="demo", help="Workspace slug (default: demo)"
    )
    parser.add_argument(
        "--mode",
        choices=("all", *MODES),
        default="all",
        help="Which retrieval mode to run (default: all)",
    )
    parser.add_argument(
        "--limit", type=int, default=3, help="Citations per query (default: 3)"
    )
    parser.add_argument(
        "--query",
        action="append",
        dest="queries",
        help="Run only this query; repeat the flag for several queries",
    )
    parser.add_argument(
        "--json-output",
        type=Path,
        default=None,
        help="Optional path for the full JSON results",
    )
    args = parser.parse_args()
    queries = tuple(args.queries) if args.queries else QUERIES
    modes = MODES if args.mode == "all" else (args.mode,)

    settings = Settings()
    store = create_store(settings)
    try:
        service = RagService(store, settings, get_embedder(settings))
        print(
            f"store={store.kind} workspace={args.workspace} "
            f"embedding_model={settings.rag_embedding_model}"
        )
        documents = _ingest(service, args.workspace)
        print()

        all_results: list[dict[str, Any]] = []
        for query in queries:
            print(f"query: {query}")
            per_mode: dict[str, Any] = {}
            for mode in modes:
                response = service.search(
                    workspace_slug=args.workspace,
                    query=query,
                    mode=mode,
                    limit=args.limit,
                )
                per_mode[mode] = response
                print(
                    f"  {mode:7s} {response['latency_ms']:6.2f} ms | "
                    f"dense_candidates={response['dense_candidates']} "
                    f"lexical_candidates={response['lexical_candidates']}"
                )
                _print_hits(response["citations"])
            all_results.append({"query": query, "modes": per_mode})
            print()

        if args.json_output is not None:
            payload = {
                "store": store.kind,
                "workspace": args.workspace,
                "embedding_model": settings.rag_embedding_model,
                "documents": documents,
                "results": all_results,
            }
            args.json_output.parent.mkdir(parents=True, exist_ok=True)
            args.json_output.write_text(
                json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8"
            )
            print(f"wrote {args.json_output}")
    finally:
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
