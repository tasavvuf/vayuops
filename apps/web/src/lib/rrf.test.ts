import { describe, expect, it } from "vitest";
import {
  DEFAULT_RRF_OPTIONS,
  fuseRrf,
  isServerFusion,
  rrfScore,
  rrfTerm,
  type RrfCandidate,
} from "./rrf";

const candidates: RrfCandidate[] = [
  { chunk_id: "a", dense_rank: 1, lexical_rank: 3 },
  { chunk_id: "b", dense_rank: 2, lexical_rank: null },
  { chunk_id: "c", dense_rank: null, lexical_rank: 1 },
  { chunk_id: "d", dense_rank: 3, lexical_rank: 2 },
];

describe("rrfTerm", () => {
  it("returns weight / (k + rank) and zero for missing ranks", () => {
    expect(rrfTerm(1, 1, 60)).toBeCloseTo(1 / 61, 12);
    expect(rrfTerm(2, 0.5, 30)).toBeCloseTo(0.5 / 32, 12);
    expect(rrfTerm(null, 1, 60)).toBe(0);
    expect(rrfTerm(undefined, 1, 60)).toBe(0);
    expect(rrfTerm(0, 1, 60)).toBe(0);
    expect(rrfTerm(-3, 1, 60)).toBe(0);
    expect(rrfTerm(Number.NaN, 1, 60)).toBe(0);
  });

  it("returns zero when the weight is zero or negative and falls back for bad k", () => {
    expect(rrfTerm(1, 0, 60)).toBe(0);
    expect(rrfTerm(1, -1, 60)).toBe(0);
    expect(rrfTerm(1, 1, Number.NaN)).toBeCloseTo(1 / 61, 12);
    expect(rrfTerm(1, 1, -5)).toBeCloseTo(1 / 61, 12);
  });
});

describe("fuseRrf", () => {
  it("keeps keyword-only candidates scored from the dense term alone and vice versa", () => {
    const denseOnly = rrfScore(candidates[1], DEFAULT_RRF_OPTIONS);
    const lexicalOnly = rrfScore(candidates[2], DEFAULT_RRF_OPTIONS);
    expect(denseOnly).toBeCloseTo(1 / 62, 12);
    expect(lexicalOnly).toBeCloseTo(1 / 61, 12);
    expect(rrfScore(candidates[0], DEFAULT_RRF_OPTIONS)).toBeCloseTo(1 / 61 + 1 / 63, 12);
  });

  it("sorts by fused score for the server defaults", () => {
    const fused = fuseRrf(candidates);
    expect(fused.map((row) => row.item.chunk_id)).toEqual(["a", "d", "c", "b"]);
    expect(fused[0].score).toBeCloseTo(1 / 61 + 1 / 63, 12);
    expect(fused[0].denseContribution).toBeCloseTo(1 / 61, 12);
    expect(fused[0].lexicalContribution).toBeCloseTo(1 / 63, 12);
  });

  it("changes order when weights shift toward lexical or dense", () => {
    const lexicalHeavy = fuseRrf(candidates, { k: 60, denseWeight: 0, lexicalWeight: 1 });
    expect(lexicalHeavy.map((row) => row.item.chunk_id)).toEqual(["c", "d", "a", "b"]);
    expect(lexicalHeavy.at(-1)?.score).toBe(0);

    const denseHeavy = fuseRrf(candidates, { k: 60, denseWeight: 1, lexicalWeight: 0 });
    expect(denseHeavy.map((row) => row.item.chunk_id)).toEqual(["a", "b", "d", "c"]);
  });

  it("uses a smaller k to sharpen rank differences", () => {
    const smallK = fuseRrf(candidates, { k: 10, denseWeight: 1, lexicalWeight: 1 });
    const largeK = fuseRrf(candidates, { k: 1000, denseWeight: 1, lexicalWeight: 1 });
    const spread = (rows: Array<{ score: number }>) => rows[0].score - rows[2].score;
    expect(spread(smallK)).toBeGreaterThan(spread(largeK));
  });

  it("breaks ties by best single-list rank and then chunk id", () => {
    const tied: RrfCandidate[] = [
      { chunk_id: "z", dense_rank: 2, lexical_rank: null },
      { chunk_id: "y", dense_rank: 1, lexical_rank: null },
      { chunk_id: "b", dense_rank: 2, lexical_rank: 2 },
      { chunk_id: "a", dense_rank: 2, lexical_rank: 2 },
    ];
    const fused = fuseRrf(tied);
    expect(fused.map((row) => row.item.chunk_id)).toEqual(["a", "b", "y", "z"]);
  });

  it("never invents scores for candidates with no ranks", () => {
    const fused = fuseRrf([{ chunk_id: "none" }]);
    expect(fused[0].score).toBe(0);
    expect(fused[0].item.chunk_id).toBe("none");
  });

  it("round-trips the default options through isServerFusion", () => {
    expect(isServerFusion(DEFAULT_RRF_OPTIONS)).toBe(true);
    expect(isServerFusion({ ...DEFAULT_RRF_OPTIONS, k: 61 })).toBe(false);
    expect(isServerFusion({ ...DEFAULT_RRF_OPTIONS, lexicalWeight: 0.7 })).toBe(false);
  });
});
