export type FindingSeverity = "low" | "medium" | "high" | "critical";
export type FindingCategory = "blueprint" | "plugin" | "patch" | "upstream" | "evaluator";

export interface Finding {
  severity: FindingSeverity;
  category: FindingCategory;
  text: string;
  fix_target: string;
  citations: string[];
}

export interface SessionEvidence {
  id: string;
  history: unknown[];
  tools: unknown[];
  persisted?: unknown;
}

export interface SessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
}

export interface CostSummary {
  totalUsd: number | null;
  bySession: Record<string, number | null>;
  tokensBySession?: Record<string, SessionTokenUsage>;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
}

export interface EvidenceBundle {
  sessions: SessionEvidence[];
  records: Record<string, unknown>[];
  citations: Record<string, unknown>;
  gaps: string[];
  costs: CostSummary;
}

export interface Review {
  findings: Finding[];
}

export interface RubricReport {
  model: string;
  provider: string | null;
  estimatedInputTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Provider-reported USD cost, null when omitted. Never fabricated. */
  costUsd: number | null;
  probabilities: Record<string, number>;
  /** Predicate keys with probability >= 0.5. */
  flagged: string[];
}
