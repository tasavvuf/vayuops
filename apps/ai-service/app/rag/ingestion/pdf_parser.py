"""Extract text from SOP PDFs and split it with heading-aware recursive chunking.

pypdf reads pages one at a time and returns layout-mode text so paragraph and line
breaks survive. Headings are inferred from numbered lines (``1.``, ``2.1``, ...)
and carried as a path, so a chunk never crosses a section boundary or a page.

Chunk sizes are approximate token counts: one token is a whitespace-delimited
word or code like ``CRANE-L2`` or ``55``. That keeps parsing free of the embedding
model's tokenizer and fast enough for laptop CPUs.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from io import BytesIO

from pypdf import PdfReader
from pypdf.errors import PdfReadError

DEFAULT_CHUNK_SIZE = 450
DEFAULT_CHUNK_OVERLAP = 60
DEFAULT_TITLE = "Untitled SOP"

# Numbered headings such as "1. Purpose and scope" or "3.2 CRANE-L2 level".
_HEADING_RE = re.compile(r"^(?P<number>\d+(?:\.\d+){0,3})\.?\s+(?P<title>[A-Z][^.!?]{1,88})$")
_FOOTER_RE = re.compile(r"^\s*Synthetic sample SOP \| VayuOps demo data\s+Page\s+\d+\s*$")
_PAGE_NUMBER_ONLY_RE = re.compile(r"^\s*Page\s+\d+(?:\s+of\s+\d+)?\s*$", re.IGNORECASE)
_BULLET_RE = re.compile(r"^\s*[-*\u2022]\s+")
_TOKEN_RE = re.compile(r"\S+")
_WHITESPACE_RE = re.compile(r"\s+")

# Ordered from strongest structure to weakest. The joiner is used when pieces
# are merged back together at that level.
_SEPARATORS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\n\s*\n"), "\n\n"),
    (re.compile(r"\n+"), "\n"),
    (re.compile(r"(?<=[.!?])\s+"), " "),
    (re.compile(r"(?<=[;:])\s+"), " "),
    (re.compile(r"\s+"), " "),
)


class PdfExtractionError(ValueError):
    """Raised when uploaded bytes are not a readable text PDF."""


@dataclass(frozen=True)
class PageSection:
    """Text from one page under one inferred heading path."""

    page_num: int
    heading_path: str
    text: str


@dataclass(frozen=True)
class ParsedPdf:
    title: str
    page_count: int
    sections: tuple[PageSection, ...]


@dataclass(frozen=True)
class TextChunk:
    chunk_index: int
    page_num: int | None
    heading_path: str | None
    content: str
    token_count: int


def approximate_token_count(text: str) -> int:
    """Count whitespace-separated words/codes as a cheap token proxy."""

    return len(_TOKEN_RE.findall(text))


def _clean_line(line: str) -> str:
    return line.replace("\u00a0", " ").rstrip()


def _is_noise_line(line: str) -> bool:
    if not line.strip():
        return True
    if _FOOTER_RE.match(line) or _PAGE_NUMBER_ONLY_RE.match(line):
        return True
    return False


def _parse_heading(line: str) -> tuple[str, str] | None:
    stripped = line.strip()
    if not stripped or len(stripped) > 95 or stripped.endswith("."):
        return None
    match = _HEADING_RE.match(stripped)
    if match is None:
        return None
    number = match.group("number")
    title = match.group("title").strip()
    # Reject lines that look like measurements or prose, such as "2.4 km away".
    first_word = title.split()[0]
    if not first_word[:1].isupper():
        return None
    if any(ch in title for ch in ("|", "=", "+")):
        return None
    return number, stripped


def _heading_depth(number: str) -> int:
    return number.count(".") + 1


def _push_heading(stack: list[tuple[str, str]], number: str, heading: str) -> None:
    depth = _heading_depth(number)
    while stack and _heading_depth(stack[-1][0]) >= depth:
        stack.pop()
    # A subheading without its parent still reads sensibly as its own path.
    stack.append((number, heading))


def _heading_path(stack: Sequence[tuple[str, str]]) -> str:
    return " > ".join(heading for _, heading in stack) if stack else "Front matter"


def _indent_width(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _lines_to_paragraphs(lines: Sequence[str]) -> list[str]:
    """Join wrapped PDF lines into paragraphs and bullet items."""

    paragraphs: list[str] = []
    current: list[str] = []
    current_is_bullet = False
    bullet_indent = 0

    def flush() -> None:
        nonlocal current, current_is_bullet
        if current:
            text = " ".join(part.strip() for part in current if part.strip())
            text = _WHITESPACE_RE.sub(" ", text).strip()
            if text:
                paragraphs.append(text)
        current = []
        current_is_bullet = False

    for raw in lines:
        line = _clean_line(raw)
        if not line.strip():
            continue
        stripped = line.strip()
        indent = _indent_width(line)

        if _BULLET_RE.match(line):
            flush()
            current = [stripped]
            current_is_bullet = True
            bullet_indent = indent
            continue

        if current_is_bullet:
            # Continuation lines of a wrapped bullet sit deeper than the dash.
            continues_bullet = indent > bullet_indent or (
                bool(current) and not current[-1].rstrip().endswith((".", "!", "?", ":"))
            )
            if continues_bullet:
                current.append(stripped)
                continue
            flush()

        if current:
            previous = current[-1].rstrip()
            # Start a new paragraph after a finished sentence when the next line
            # begins with a capital letter (or a new numbered/coded step).
            sentence_end = previous.endswith((".", "!", "?", ":"))
            if sentence_end and (stripped[:1].isupper() or stripped[:1].isdigit()):
                flush()
        current.append(stripped)

    flush()
    return paragraphs


def _extract_page_sections(
    lines: Sequence[str],
    page_num: int,
    heading_stack: list[tuple[str, str]],
) -> list[PageSection]:
    sections: list[PageSection] = []
    buffer: list[str] = []
    current_path = _heading_path(heading_stack)

    def flush_buffer() -> None:
        nonlocal buffer, current_path
        if not buffer:
            return
        paragraphs = _lines_to_paragraphs(buffer)
        if paragraphs:
            body = "\n".join(paragraphs).strip()
            if body:
                sections.append(
                    PageSection(
                        page_num=page_num,
                        heading_path=current_path,
                        text=body,
                    )
                )
        buffer = []

    for raw_line in lines:
        heading = _parse_heading(raw_line)
        if heading is not None:
            flush_buffer()
            number, text_heading = heading
            _push_heading(heading_stack, number, text_heading)
            current_path = _heading_path(heading_stack)
            continue
        buffer.append(raw_line)
    flush_buffer()
    return sections


def extract_pdf_sections(pdf_bytes: bytes) -> tuple[str | None, int, list[PageSection]]:
    """Return (pdf metadata title, page count, page sections) from PDF bytes."""

    if not pdf_bytes or not pdf_bytes.lstrip().startswith(b"%PDF-"):
        raise PdfExtractionError("file does not look like a PDF")
    try:
        reader = PdfReader(BytesIO(pdf_bytes))
    except (PdfReadError, ValueError) as exc:
        raise PdfExtractionError(f"could not read PDF: {exc}") from exc
    if reader.is_encrypted:
        try:
            decrypted = reader.decrypt("")
        except Exception as exc:  # pypdf raises several error types here
            raise PdfExtractionError("encrypted PDFs are not supported") from exc
        if not decrypted:
            raise PdfExtractionError("encrypted PDFs are not supported")
    page_count = len(reader.pages)
    if page_count == 0:
        raise PdfExtractionError("PDF has no pages")

    metadata_title: str | None = None
    try:
        raw_title = reader.metadata.title if reader.metadata is not None else None
        if isinstance(raw_title, str) and raw_title.strip():
            metadata_title = _WHITESPACE_RE.sub(" ", raw_title).strip()
    except Exception:
        metadata_title = None

    heading_stack: list[tuple[str, str]] = []
    sections: list[PageSection] = []

    for page_index, page in enumerate(reader.pages, start=1):
        try:
            text = page.extract_text(extraction_mode="layout") or ""
        except Exception:
            text = ""
        if not text.strip():
            try:
                text = page.extract_text() or ""
            except Exception as exc:
                raise PdfExtractionError(f"could not extract page {page_index}: {exc}") from exc
        lines = [line for line in text.splitlines() if not _is_noise_line(line)]
        if not any(line.strip() for line in lines):
            continue
        sections.extend(_extract_page_sections(lines, page_index, heading_stack))

    if not sections:
        raise PdfExtractionError("PDF contains no extractable text")
    return metadata_title, page_count, sections


def _split_tokens_fallback(text: str, max_tokens: int) -> list[str]:
    """Last resort: cut a whitespace-free monster into token-sized slices."""

    tokens = list(_TOKEN_RE.finditer(text))
    if len(tokens) <= max_tokens:
        return [text.strip()] if text.strip() else []
    parts: list[str] = []
    for start in range(0, len(tokens), max_tokens):
        group = tokens[start : start + max_tokens]
        if group:
            parts.append(text[group[0].start() : group[-1].end()].strip())
    return [part for part in parts if part]


def _recursive_split(text: str, max_tokens: int, level: int = 0) -> list[str]:
    """Split text into ordered pieces no larger than max_tokens."""

    cleaned = text.strip()
    if not cleaned:
        return []
    if approximate_token_count(cleaned) <= max_tokens:
        return [cleaned]
    if level >= len(_SEPARATORS):
        return _split_tokens_fallback(cleaned, max_tokens)

    pattern, joiner = _SEPARATORS[level]
    raw_parts = [part.strip() for part in pattern.split(cleaned) if part.strip()]
    if len(raw_parts) <= 1:
        return _recursive_split(cleaned, max_tokens, level + 1)

    pieces: list[str] = []
    for part in raw_parts:
        if approximate_token_count(part) <= max_tokens:
            pieces.append(part)
        else:
            pieces.extend(_recursive_split(part, max_tokens, level + 1))

    merged: list[str] = []
    current = ""
    current_tokens = 0
    for piece in pieces:
        piece_tokens = approximate_token_count(piece)
        if not current:
            current = piece
            current_tokens = piece_tokens
            continue
        if current_tokens + piece_tokens <= max_tokens:
            current = f"{current}{joiner}{piece}"
            current_tokens += piece_tokens
        else:
            merged.append(current)
            current = piece
            current_tokens = piece_tokens
    if current:
        merged.append(current)
    return merged


def _tail_tokens(text: str, count: int) -> str:
    if count <= 0:
        return ""
    tokens = list(_TOKEN_RE.finditer(text))
    if len(tokens) <= count:
        return text.strip()
    return text[tokens[-count].start() : tokens[-1].end()].strip()


def chunk_sections(
    sections: Sequence[PageSection],
    *,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    chunk_overlap: int = DEFAULT_CHUNK_OVERLAP,
) -> list[TextChunk]:
    """Chunk page sections without crossing heading or page boundaries.

    Each section is split recursively on paragraph, line, sentence, clause, and
    whitespace boundaries. Consecutive chunks inside the same section repeat the
    last ``chunk_overlap`` tokens of the previous chunk.
    """

    if chunk_size < 1:
        raise ValueError("chunk_size must be at least 1")
    if chunk_overlap < 0:
        raise ValueError("chunk_overlap cannot be negative")
    if chunk_overlap >= chunk_size:
        raise ValueError("chunk_overlap must be smaller than chunk_size")

    new_token_budget = chunk_size - chunk_overlap
    chunks: list[TextChunk] = []
    for section in sections:
        base_units = _recursive_split(section.text, new_token_budget)
        previous_tail = ""
        for unit in base_units:
            content = f"{previous_tail} {unit}".strip() if previous_tail else unit
            content = content.strip()
            if not content:
                continue
            token_count = approximate_token_count(content)
            if token_count > chunk_size:
                # Should not happen with valid inputs, but keep the guarantee.
                content = " ".join(_TOKEN_RE.findall(content)[:chunk_size])
                token_count = approximate_token_count(content)
            chunks.append(
                TextChunk(
                    chunk_index=len(chunks),
                    page_num=section.page_num,
                    heading_path=section.heading_path,
                    content=content,
                    token_count=token_count,
                )
            )
            previous_tail = _tail_tokens(content, chunk_overlap)
    return chunks


def parse_pdf(
    pdf_bytes: bytes,
    *,
    title: str | None = None,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    chunk_overlap: int = DEFAULT_CHUNK_OVERLAP,
) -> tuple[str, int, list[TextChunk]]:
    """Extract, title, and chunk a PDF in one call."""

    metadata_title, page_count, sections = extract_pdf_sections(pdf_bytes)
    resolved_title = (title or "").strip() or metadata_title or _first_heading(sections)
    if not resolved_title:
        resolved_title = DEFAULT_TITLE
    chunks = chunk_sections(sections, chunk_size=chunk_size, chunk_overlap=chunk_overlap)
    if not chunks:
        raise PdfExtractionError("PDF text produced no chunks")
    return resolved_title, page_count, chunks


def _first_heading(sections: Sequence[PageSection]) -> str | None:
    for section in sections:
        path = section.heading_path.strip()
        if path and path != "Front matter":
            return path.split(" > ")[0]
    return None
