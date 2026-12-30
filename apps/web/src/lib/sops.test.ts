import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES } from "./schemas";
import {
  previewHybridRrf,
  titleFromFilename,
  validateSopFile,
} from "./sops";
import { DEFAULT_RRF_OPTIONS } from "./rrf";
import type { RagCitation } from "./types";

function citation(partial: Partial<RagCitation> & { chunk_id: string }): RagCitation {
  return {
    document_id: "doc-1",
    document_title: "Cyclone SOP",
    excerpt: "excerpt",
    source_verified: true,
    injection_flags: [],
    ...partial,
  };
}

describe("validateSopFile", () => {
  it("accepts a normal PDF by mime type", () => {
    expect(
      validateSopFile({ name: "sop.bin", type: "application/pdf", size: 1024 }),
    ).toBeNull();
  });

  it("accepts a .pdf extension when the browser leaves the mime type blank", () => {
    expect(validateSopFile({ name: "Cyclone_SOP.PDF", type: "", size: 1024 })).toBeNull();
  });

  it("rejects non-PDF files", () => {
    expect(
      validateSopFile({ name: "notes.txt", type: "text/plain", size: 1024 }),
    ).toMatch(/only pdf/i);
  });

  it("rejects empty files", () => {
    expect(
      validateSopFile({ name: "sop.pdf", type: "application/pdf", size: 0 }),
    ).toMatch(/empty/i);
  });

  it("rejects files over the 12 MB limit", () => {
    const message = validateSopFile({
      name: "big.pdf",
      type: "application/pdf",
      size: MAX_UPLOAD_BYTES + 1,
    });
    expect(message).toMatch(/12 MB/);
  });
});

describe("titleFromFilename", () => {
  it("strips the extension and separators", () => {
    expect(titleFromFilename("cyclone_sop-v2.pdf")).toBe("cyclone sop v2");
  });

  it("keeps dots inside the filename", () => {
    expect(titleFromFilename("port.closure.v3.final.pdf")).toBe("port.closure.v3.final");
  });

  it("falls back for empty names", () => {
    expect(titleFromFilename("_.pdf")).toBe("Untitled SOP");
  });
});

describe("previewHybridRrf", () => {
  // Hybrid responses arrive already ordered by the server's own RRF score.
  const rows = [
    citation({ chunk_id: "b", dense_rank: 2, lexical_rank: 1, rrf_score: 1 / 62 + 1 / 61 }),
    citation({ chunk_id: "a", dense_rank: 1, lexical_rank: null, rrf_score: 1 / 61 }),
    citation({ chunk_id: "c", dense_rank: null, lexical_rank: 2, rrf_score: 1 / 62 }),
  ];

  it("keeps the server ordering at the server defaults", () => {
    const preview = previewHybridRrf(rows, DEFAULT_RRF_OPTIONS);
    expect(preview.map((row) => row.citation.chunk_id)).toEqual(["b", "a", "c"]);
    expect(preview.every((row) => !row.moved)).toBe(true);
    expect(preview.map((row) => row.previewRank)).toEqual([1, 2, 3]);
    expect(preview.map((row) => row.serverRank)).toEqual([1, 2, 3]);
  });

  it("moves a lexical-only hit up when the lexical weight rises", () => {
    const preview = previewHybridRrf(rows, {
      k: 60,
      denseWeight: 1,
      lexicalWeight: 2,
    });
    // c gets 2/62 = 0.03226, a gets 1/61 = 0.01639, b gets 1/62 + 2/61 = 0.0489
    expect(preview.map((row) => row.citation.chunk_id)).toEqual(["b", "c", "a"]);
    const c = preview.find((row) => row.citation.chunk_id === "c")!;
    expect(c.rankDelta).toBe(1);
    expect(c.moved).toBe(true);
    expect(c.denseContribution).toBe(0);
    expect(c.lexicalContribution).toBeCloseTo(2 / 62);
  });

  it("drops lexical-only candidates to score zero when lexical weight is zero", () => {
    const preview = previewHybridRrf(rows, {
      k: 60,
      denseWeight: 1,
      lexicalWeight: 0,
    });
    const byId = new Map(preview.map((row) => [row.citation.chunk_id, row]));
    expect(byId.get("c")!.previewScore).toBe(0);
    expect(preview[preview.length - 1].citation.chunk_id).toBe("c");
  });

  it("reports the server rrf score next to the preview score", () => {
    const preview = previewHybridRrf(rows, DEFAULT_RRF_OPTIONS);
    const c = preview.find((row) => row.citation.chunk_id === "c")!;
    expect(c.serverScore).toBeCloseTo(c.previewScore);
    expect(c.serverRank).toBe(3);
  });

  it("handles an empty result list", () => {
    expect(previewHybridRrf([], DEFAULT_RRF_OPTIONS)).toEqual([]);
  });
});
