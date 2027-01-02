"""Application service for PDF SOP ingestion, listing, and retrieval."""

from __future__ import annotations

import hashlib
import re
import time
from pathlib import Path
from typing import Any

from app.config import Settings
from app.rag.embeddings import Embedder
from app.rag.ingestion.pdf_parser import (
    PdfExtractionError,
    TextChunk,
    parse_pdf,
)
from app.rag.reranker import Reranker
from app.rag.retriever import RetrievalMode, RetrievalOptions, Retriever
from app.rag.safety import detect_injection
from app.store import DuplicateSopDocumentError, Store

ALLOWED_PDF_MIME_TYPES = frozenset({"application/pdf"})
_WORKSPACE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


class UploadTooLargeError(ValueError):
    """Raised when an uploaded PDF exceeds the configured size limit."""


class UnsupportedMediaTypeError(ValueError):
    """Raised when an upload is not declared or detected as a PDF."""


class WorkspaceNotFoundError(LookupError):
    """Raised when a workspace slug does not exist yet."""

    def __init__(self, slug: str) -> None:
        super().__init__(f"unknown workspace: {slug}")
        self.slug = slug


def normalize_workspace_slug(slug: str) -> str:
    cleaned = slug.strip().lower()
    if not _WORKSPACE_SLUG_RE.match(cleaned):
        raise ValueError(
            "workspace must be 1-64 lowercase letters, digits, hyphens, or underscores"
        )
    return cleaned


def _embedding_text(chunk: TextChunk) -> str:
    heading = (chunk.heading_path or "").strip()
    if heading and heading != "Front matter":
        return f"{heading}\n{chunk.content}"
    return chunk.content


class RagService:
    def __init__(
        self,
        store: Store,
        settings: Settings,
        embedder: Embedder,
        *,
        reranker: Reranker | None = None,
    ) -> None:
        self.store = store
        self.settings = settings
        self.embedder = embedder
        self.reranker = reranker
        self.options = RetrievalOptions(
            rrf_k=settings.rag_rrf_k,
            dense_weight=settings.rag_dense_weight,
            lexical_weight=settings.rag_lexical_weight,
            candidate_limit=settings.rag_candidate_limit,
        )

    def ingest_pdf(
        self,
        *,
        workspace_slug: str,
        filename: str | None,
        content_type: str | None,
        data: bytes,
        title: str | None = None,
        chunk_size: int | None = None,
        chunk_overlap: int | None = None,
    ) -> dict[str, Any]:
        slug = normalize_workspace_slug(workspace_slug)
        declared_mime = (content_type or "").split(";", 1)[0].strip().lower()
        if declared_mime not in ALLOWED_PDF_MIME_TYPES:
            raise UnsupportedMediaTypeError(
                f"expected a PDF upload (application/pdf), got {declared_mime or 'no content type'}"
            )
        max_bytes = self.settings.rag_max_upload_mb * 1024 * 1024
        if len(data) > max_bytes:
            raise UploadTooLargeError(
                f"PDF exceeds the {self.settings.rag_max_upload_mb} MB upload limit"
            )
        if not data:
            raise PdfExtractionError("uploaded file is empty")

        resolved_chunk_size = (
            self.settings.rag_chunk_size_tokens if chunk_size is None else chunk_size
        )
        resolved_chunk_overlap = (
            self.settings.rag_chunk_overlap_tokens if chunk_overlap is None else chunk_overlap
        )
        if resolved_chunk_size < 1:
            raise ValueError("chunk_size must be at least 1")
        if resolved_chunk_overlap < 0:
            raise ValueError("chunk_overlap cannot be negative")
        if resolved_chunk_overlap >= resolved_chunk_size:
            raise ValueError("chunk_overlap must be smaller than chunk_size")

        checksum = hashlib.sha256(data).hexdigest()
        existing_workspace = self.store.get_workspace_by_slug(slug)
        if existing_workspace is not None:
            duplicate = self.store.get_sop_document_by_checksum(existing_workspace["id"], checksum)
            if duplicate is not None:
                return {
                    "document": duplicate,
                    "deduplicated": True,
                    "chunks_created": 0,
                }

        resolved_title, page_count, chunks = parse_pdf(
            data,
            title=title,
            chunk_size=resolved_chunk_size,
            chunk_overlap=resolved_chunk_overlap,
        )
        if page_count > self.settings.rag_max_pdf_pages:
            raise PdfExtractionError(
                f"PDF has {page_count} pages; the limit is {self.settings.rag_max_pdf_pages}"
            )

        embed_inputs = [_embedding_text(chunk) for chunk in chunks]
        vectors = self.embedder.encode(embed_inputs, task_type="RETRIEVAL_DOCUMENT")
        if len(vectors) != len(chunks):
            raise RuntimeError(f"embedder returned {len(vectors)} vectors for {len(chunks)} chunks")

        workspace = existing_workspace or self.store.ensure_workspace(
            slug, slug.replace("-", " ").replace("_", " ").title()
        )
        document_payload = {
            "workspace_id": workspace["id"],
            "title": resolved_title,
            "source_filename": Path(filename).name if filename else None,
            "mime_type": "application/pdf",
            "checksum_sha256": checksum,
            "page_count": page_count,
            "status": "ready",
        }
        chunk_payloads: list[dict[str, Any]] = []
        for chunk, embed_text, vector in zip(chunks, embed_inputs, vectors, strict=True):
            flags = detect_injection(embed_text)
            chunk_payloads.append(
                {
                    "chunk_index": chunk.chunk_index,
                    "page_num": chunk.page_num,
                    "heading_path": chunk.heading_path,
                    "content": chunk.content,
                    "token_count": chunk.token_count,
                    "embedding": vector,
                    "metadata": {
                        "injection_flags": flags,
                        "suspicious_instruction": bool(flags),
                        "embedding_model": self.embedder.model_name,
                    },
                }
            )

        try:
            document = self.store.insert_sop_document(document_payload, chunk_payloads)
        except DuplicateSopDocumentError:
            # Another request inserted the same bytes between our check and insert.
            duplicate = self.store.get_sop_document_by_checksum(workspace["id"], checksum)
            if duplicate is None:
                raise
            return {
                "document": duplicate,
                "deduplicated": True,
                "chunks_created": 0,
            }
        return {
            "document": document,
            "deduplicated": False,
            "chunks_created": len(chunk_payloads),
        }

    def list_documents(self, *, workspace_slug: str, limit: int = 100) -> list[dict[str, Any]]:
        slug = normalize_workspace_slug(workspace_slug)
        workspace = self.store.get_workspace_by_slug(slug)
        if workspace is None:
            raise WorkspaceNotFoundError(slug)
        return self.store.list_sop_documents(workspace_id=workspace["id"], limit=limit)

    def search(
        self,
        *,
        workspace_slug: str,
        query: str,
        mode: RetrievalMode = "hybrid",
        limit: int = 5,
        use_reranker: bool = False,
    ) -> dict[str, Any]:
        slug = normalize_workspace_slug(workspace_slug)
        workspace = self.store.get_workspace_by_slug(slug)
        if workspace is None:
            raise WorkspaceNotFoundError(slug)
        started = time.perf_counter()
        retriever = Retriever(
            self.store,
            self.embedder,
            options=self.options,
            reranker=self.reranker,
        )
        result = retriever.search(
            workspace_id=workspace["id"],
            query=query,
            mode=mode,
            limit=limit,
            use_reranker=use_reranker,
        )
        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        embedding_used = mode in ("dense", "hybrid")
        return {
            "query": result.query,
            "mode": result.mode,
            "workspace": workspace["slug"],
            "workspace_id": workspace["id"],
            "limit": limit,
            "use_reranker": use_reranker,
            "reranked": result.reranked,
            "citations": result.citations,
            "untrusted_context": result.untrusted_context,
            "dense_candidates": result.dense_candidates,
            "lexical_candidates": result.lexical_candidates,
            "latency_ms": latency_ms,
            "embedding_model": self.embedder.model_name if embedding_used else None,
            "reranker_model": (self.settings.rag_reranker_model if result.reranked else None),
        }
