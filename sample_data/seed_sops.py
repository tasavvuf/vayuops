#!/usr/bin/env python3
"""Upload the four synthetic sample SOP PDFs to a running VayuOps AI service.

Run after starting apps/ai-service:

    python sample_data/seed_sops.py --api-url http://localhost:8000

The first upload embeds chunks through the configured embedder (Gemini by
default, so GEMINI_API_KEY must be set; legacy local MiniLM needs the train
extra). Re-running is safe: the service deduplicates by SHA-256 per workspace
and returns the existing document.

Uses only the standard library so it runs outside the service virtualenv.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

DEFAULT_API_URL = "http://localhost:8000"
DEFAULT_WORKSPACE = "default"
SOPS_DIR = Path(__file__).resolve().parent / "sops"


def _multipart_body(
    *,
    boundary: str,
    fields: dict[str, str],
    filename: str,
    content_type: str,
    data: bytes,
) -> bytes:
    parts: list[bytes] = []
    for name, value in fields.items():
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                f"{value}\r\n"
            ).encode()
        )
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode()
        + data
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts)


def _upload(
    api_url: str,
    *,
    workspace: str,
    pdf_path: Path,
    timeout: float,
) -> dict:
    boundary = f"----VayuOpsBoundary{uuid.uuid4().hex}"
    body = _multipart_body(
        boundary=boundary,
        fields={"workspace": workspace},
        filename=pdf_path.name,
        content_type="application/pdf",
        data=pdf_path.read_bytes(),
    )
    request = urllib.request.Request(
        url=f"{api_url.rstrip('/')}/rag/ingest",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--api-url",
        default=DEFAULT_API_URL,
        help="Base URL of the ai-service (default: %(default)s)",
    )
    parser.add_argument(
        "--workspace",
        default=DEFAULT_WORKSPACE,
        help="Workspace slug to ingest into (default: %(default)s)",
    )
    parser.add_argument(
        "--pdf-dir",
        type=Path,
        default=SOPS_DIR,
        help="Directory containing sample SOP PDFs (default: sample_data/sops)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=180.0,
        help="Per-file request timeout in seconds; first call loads the model (default: 180)",
    )
    args = parser.parse_args()

    pdfs = sorted(args.pdf_dir.glob("*.pdf"))
    if not pdfs:
        print(f"no PDF files found in {args.pdf_dir}", file=sys.stderr)
        return 1

    failures = 0
    total_chunks = 0
    for pdf_path in pdfs:
        try:
            body = _upload(
                args.api_url,
                workspace=args.workspace,
                pdf_path=pdf_path,
                timeout=args.timeout,
            )
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            print(f"{pdf_path.name}: HTTP {exc.code}: {detail}", file=sys.stderr)
            failures += 1
            continue
        except urllib.error.URLError as exc:
            print(f"{pdf_path.name}: could not reach {args.api_url}: {exc.reason}", file=sys.stderr)
            failures += 1
            continue
        document = body.get("document", {})
        deduplicated = bool(body.get("deduplicated"))
        chunks_created = int(body.get("chunks_created", 0))
        total_chunks += chunks_created
        state = "already ingested" if deduplicated else f"{chunks_created} chunks"
        print(
            f"{pdf_path.name} -> {document.get('title', '?')} "
            f"(workspace={document.get('workspace_slug', args.workspace)}, {state})"
        )

    if failures:
        print(f"{failures} of {len(pdfs)} uploads failed", file=sys.stderr)
        return 1
    print(
        f"uploaded {len(pdfs)} sample SOPs ({total_chunks} new chunks) "
        f"to workspace '{args.workspace}'"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
