import pytest

from app.config import REPO_ROOT
from app.rag.ingestion.pdf_parser import (
    PageSection,
    PdfExtractionError,
    approximate_token_count,
    chunk_sections,
    extract_pdf_sections,
    parse_pdf,
)

SOPS_DIR = REPO_ROOT / "sample_data" / "sops"


def _tokens(text: str) -> list[str]:
    return text.split()


def test_parse_sample_sops_preserves_headings_pages_and_bullets() -> None:
    expected = {
        "port_high_wind_sop.pdf": ("Port High Wind Operations SOP", 2),
        "fleet_flood_rerouting_sop.pdf": ("Fleet Flood Rerouting and Staging SOP", 2),
        "solar_heat_dust_sop.pdf": ("Solar Plant Heat and Dust Response SOP", 2),
        "incident_comms_escalation_sop.pdf": ("Incident Communications and Escalation SOP", 2),
    }
    for filename, (title, pages) in expected.items():
        pdf_bytes = (SOPS_DIR / filename).read_bytes()
        parsed_title, page_count, chunks = parse_pdf(pdf_bytes)
        assert parsed_title == title
        assert page_count == pages
        assert len(chunks) >= 6
        assert [chunk.chunk_index for chunk in chunks] == list(range(len(chunks)))
        assert {chunk.page_num for chunk in chunks} == {1, 2}
        combined = "\n".join(chunk.content for chunk in chunks)
        assert "SYNTHETIC SAMPLE SOP" in combined
        assert "Synthetic sample SOP | VayuOps demo data" not in combined
        assert "Page 1" not in combined

    port_title, _pages, port_chunks = parse_pdf((SOPS_DIR / "port_high_wind_sop.pdf").read_bytes())
    assert port_title == "Port High Wind Operations SOP"
    crane_chunk = next(
        chunk
        for chunk in port_chunks
        if chunk.heading_path == "2. Warning levels and thresholds > 2.2 CRANE-L2 suspension level"
    )
    assert "gusts reach 60 km/h" in crane_chunk.content
    tie_down = next(
        chunk for chunk in port_chunks if chunk.heading_path == "3. Crane tie-down procedure"
    )
    assert "- Finish or safely land any suspended load" in tie_down.content
    assert "\n" in tie_down.content


def test_parse_pdf_uses_upload_title_and_rejects_non_pdf() -> None:
    pdf_bytes = (SOPS_DIR / "solar_heat_dust_sop.pdf").read_bytes()
    title, _, _ = parse_pdf(pdf_bytes, title="Custom Solar Title")
    assert title == "Custom Solar Title"

    with pytest.raises(PdfExtractionError, match="does not look like a PDF"):
        parse_pdf(b"not really a pdf")
    with pytest.raises(PdfExtractionError):
        parse_pdf(b"%PDF-1.7\nbroken bytes with no xref")
    with pytest.raises(PdfExtractionError, match="no extractable text"):
        extract_pdf_sections(_blank_pdf())


def _blank_pdf() -> bytes:
    from io import BytesIO

    from reportlab.pdfgen import canvas

    buffer = BytesIO()
    pdf = canvas.Canvas(buffer)
    pdf.drawString(72, 720, "")
    pdf.showPage()
    pdf.save()
    return buffer.getvalue()


def test_chunk_sections_never_cross_heading_or_page_boundaries() -> None:
    first = PageSection(
        page_num=1,
        heading_path="2. Warning levels > 2.1 Watch level",
        text="Wind watch begins at 55 km/h gust.",
    )
    second = PageSection(
        page_num=2,
        heading_path="2. Warning levels > 2.2 CRANE-L2 level",
        text="Tie down cranes within 45 minutes.",
    )
    chunks = chunk_sections([first, second])
    assert len(chunks) == 2
    assert chunks[0].page_num == 1
    assert chunks[0].heading_path == "2. Warning levels > 2.1 Watch level"
    assert "CRANE-L2" not in chunks[0].content
    assert chunks[1].page_num == 2
    assert chunks[1].heading_path == "2. Warning levels > 2.2 CRANE-L2 level"
    assert "Wind watch" not in chunks[1].content
    assert [chunk.chunk_index for chunk in chunks] == [0, 1]


def test_chunking_long_section_enforces_size_overlap_and_sentence_edges() -> None:
    sentences = [
        f"Step {index} checks the wind gust sensor and records the reading before any lift."
        for index in range(120)
    ]
    section = PageSection(
        page_num=3,
        heading_path="3. Crane tie-down procedure",
        text=" ".join(sentences),
    )
    chunks = chunk_sections([section], chunk_size=120, chunk_overlap=20)
    assert len(chunks) >= 4
    for chunk in chunks:
        assert chunk.page_num == 3
        assert chunk.heading_path == "3. Crane tie-down procedure"
        assert chunk.token_count == approximate_token_count(chunk.content)
        assert chunk.token_count <= 120
        # Recursive splitting should end chunks on a sentence when one fits.
        assert chunk.content.endswith(".")

    for previous, following in zip(chunks, chunks[1:], strict=False):
        previous_tail = _tokens(previous.content)[-20:]
        following_head = _tokens(following.content)[:20]
        assert following_head == previous_tail
        assert following.token_count <= 120

    covered = _tokens(chunks[-1].content)[-5:]
    assert "lift." in covered


def test_chunking_without_overlap_and_parameter_validation() -> None:
    section = PageSection(
        page_num=1, heading_path="1. Scope", text=" ".join(f"w{i}" for i in range(25))
    )
    chunks = chunk_sections([section], chunk_size=10, chunk_overlap=0)
    assert [chunk.token_count for chunk in chunks] == [10, 10, 5]
    assert [chunk.chunk_index for chunk in chunks] == [0, 1, 2]
    with pytest.raises(ValueError, match="smaller than chunk_size"):
        chunk_sections([section], chunk_size=10, chunk_overlap=10)
    with pytest.raises(ValueError, match="at least 1"):
        chunk_sections([section], chunk_size=0)
    with pytest.raises(ValueError, match="cannot be negative"):
        chunk_sections([section], chunk_size=10, chunk_overlap=-1)


def test_extract_pdf_sections_keeps_continued_page_under_previous_heading() -> None:
    sections = extract_pdf_sections((SOPS_DIR / "port_high_wind_sop.pdf").read_bytes())[2]
    continued = [
        section
        for section in sections
        if section.page_num == 2 and section.heading_path == "3. Crane tie-down procedure"
    ]
    assert len(continued) == 1
    assert "Manager as an exception." in continued[0].text


def test_title_falls_back_to_first_heading_when_metadata_is_empty() -> None:
    from io import BytesIO

    from reportlab.pdfgen import canvas

    buffer = BytesIO()
    pdf = canvas.Canvas(buffer)
    pdf.setTitle("")
    y = 760
    for line in ("1. Purpose and scope", "Keep the yard clear during high wind."):
        pdf.drawString(50, y, line)
        y -= 18
    pdf.showPage()
    pdf.save()

    metadata_title, page_count, sections = extract_pdf_sections(buffer.getvalue())
    assert metadata_title in (None, "")
    assert page_count == 1
    assert sections[0].heading_path == "1. Purpose and scope"
    from app.rag.ingestion.pdf_parser import parse_pdf as parse_document

    title, pages, chunks = parse_document(buffer.getvalue())
    assert title == "1. Purpose and scope"
    assert pages == 1
    assert "Keep the yard clear" in chunks[0].content
