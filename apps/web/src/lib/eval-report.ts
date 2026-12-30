/**
 * Shipped evaluation numbers shown on the observability screen. These are
 * copies of committed reports, not live API data; label them as such in the UI.
 */

export interface RiskEvalRow {
  model: string;
  accuracy: number;
  macroF1: number;
  rocAucWatch: number;
  note: string;
}

export const RISK_EVAL_REPORT = {
  title: "Disruption risk model report",
  modelVersion: "risk_mlp_v1",
  generatedAt: "2026-12-27",
  testWindows: 7836,
  sourcePath: "experiments/risk_model_report.md",
  split:
    "Chronological test split of Open-Meteo historical forecast windows (2022-01-01 to 2024-12-31). Labels come from threshold rules applied to the archive, not incident logs.",
  rows: [
    {
      model: "PyTorch MLP (tuned cutoffs)",
      accuracy: 0.9208,
      macroF1: 0.6339,
      rocAucWatch: 0.9323,
      note: "Checkpoint risk_mlp_v1, validation-tuned watch/severe cutoffs.",
    },
    {
      model: "Rule baseline",
      accuracy: 0.9086,
      macroF1: 0.5709,
      rocAucWatch: 0.7818,
      note: "Trailing-12h rubric intensity, no training.",
    },
    {
      model: "PyTorch MLP (raw argmax)",
      accuracy: 0.7906,
      macroF1: 0.4807,
      rocAucWatch: 0.9323,
      note: "Same softmax probabilities, class picked by argmax.",
    },
  ] satisfies RiskEvalRow[],
} as const;

export const AGENT_EVALS_STATUS = {
  state: "not_run",
  label: "Agent and RAG evals have not been run yet",
  detail:
    "evals/ is reserved for regression cases exported from operator feedback. No labeled cases have been exported and scored yet, so this screen does not show agent quality metrics.",
  ragSourcePath: "experiments/rag_notes.md",
  ragDetail:
    "The latest RAG evidence is a manual smoke test: 4 synthetic SOPs, 36 chunks, 11 hand-picked queries, no relevance labels and no Recall@k or MRR numbers.",
} as const;
