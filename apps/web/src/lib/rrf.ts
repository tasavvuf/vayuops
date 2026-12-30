/**
 * Reciprocal Rank Fusion preview for the SOP playground.
 *
 * The server fuses dense and lexical ranks with fixed weights (k=60, 1.0/1.0).
 * This helper only re-scores the candidates the server returned so operators
 * can see how k and the weights move results they already retrieved. It never
 * invents candidates that were not returned by dense or lexical retrieval.
 */

export interface RrfCandidate {
  chunk_id: string;
  dense_rank?: number | null;
  lexical_rank?: number | null;
}

export interface RrfOptions {
  k: number;
  denseWeight: number;
  lexicalWeight: number;
}

export interface RrfScored<T extends RrfCandidate> {
  item: T;
  score: number;
  denseContribution: number;
  lexicalContribution: number;
}

export const SERVER_RRF_K = 60;
export const SERVER_DENSE_WEIGHT = 1;
export const SERVER_LEXICAL_WEIGHT = 1;

export const DEFAULT_RRF_OPTIONS: RrfOptions = {
  k: SERVER_RRF_K,
  denseWeight: SERVER_DENSE_WEIGHT,
  lexicalWeight: SERVER_LEXICAL_WEIGHT,
};

/** Slider bounds for the preview controls. */
export const RRF_BOUNDS = {
  k: { min: 10, max: 100, step: 1 },
  denseWeight: { min: 0, max: 2, step: 0.05 },
  lexicalWeight: { min: 0, max: 2, step: 0.05 },
} as const;

/** One term of RRF. Missing, zero, or invalid ranks contribute nothing. */
export function rrfTerm(rank: number | null | undefined, weight: number, k: number): number {
  if (rank === null || rank === undefined) return 0;
  if (!Number.isFinite(rank) || rank < 1) return 0;
  if (!Number.isFinite(weight) || weight <= 0) return 0;
  const safeK = Number.isFinite(k) && k >= 0 ? k : SERVER_RRF_K;
  return weight / (safeK + rank);
}

export function rrfScore(candidate: RrfCandidate, options: RrfOptions): number {
  return (
    rrfTerm(candidate.dense_rank, options.denseWeight, options.k) +
    rrfTerm(candidate.lexical_rank, options.lexicalWeight, options.k)
  );
}

function bestRank(candidate: RrfCandidate): number {
  const ranks = [candidate.dense_rank, candidate.lexical_rank].filter(
    (rank): rank is number => typeof rank === "number" && Number.isFinite(rank) && rank >= 1,
  );
  return ranks.length > 0 ? Math.min(...ranks) : Number.POSITIVE_INFINITY;
}

/**
 * Re-score and sort candidates by fused score. Ties fall back to the better
 * single-list rank, then chunk id, so the order is deterministic.
 */
export function fuseRrf<T extends RrfCandidate>(
  candidates: readonly T[],
  options: RrfOptions = DEFAULT_RRF_OPTIONS,
): Array<RrfScored<T>> {
  return candidates
    .map((item) => {
      const denseContribution = rrfTerm(item.dense_rank, options.denseWeight, options.k);
      const lexicalContribution = rrfTerm(item.lexical_rank, options.lexicalWeight, options.k);
      return { item, score: denseContribution + lexicalContribution, denseContribution, lexicalContribution };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const rankDiff = bestRank(a.item) - bestRank(b.item);
      if (rankDiff !== 0) return rankDiff;
      return a.item.chunk_id.localeCompare(b.item.chunk_id);
    });
}

export function isServerFusion(options: RrfOptions): boolean {
  return (
    options.k === SERVER_RRF_K &&
    Math.abs(options.denseWeight - SERVER_DENSE_WEIGHT) < 1e-9 &&
    Math.abs(options.lexicalWeight - SERVER_LEXICAL_WEIGHT) < 1e-9
  );
}
