import type { DecisionLengthRange, DecisionsSettings, EvaluationSettings } from "./settings";
import type { EvidenceBundle, RubricReport } from "./types";

export interface DecisionQuestionNoul {
  type: "noul";
  instructions: string;
  criteria?: Record<string, string>;
}

export interface DecisionQuestionChoice {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface DecisionQuestionScore {
  type: "score";
  instructions: string;
  criteria: string[];
}

export type DecisionQuestion = DecisionQuestionNoul | DecisionQuestionChoice | DecisionQuestionScore;

export type DecisionAnswer =
  | { type: "noul"; noul: number; confidence?: number }
  | { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence?: number }
  | { type: "score"; score: number; probabilities?: Record<string, number>; confidence?: number }
  | { type: "refusal" };

export interface DecisionsResponse {
  id: string;
  model: string;
  provider?: string;
  answers: Record<string, DecisionAnswer>;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cost?: number;
  };
}

export const DEFAULT_RUBRIC_MODEL = "openai/gpt-6-luna-decisions";
export const DEFAULT_DECISIONS_TIMEOUT_MS = 10_000;
export const DEFAULT_RUBRIC_TIMEOUT_MS = 120_000;
/** Derive `{api_root}/alpha/decisions` from a provider API base URL. */
export function decisionsEndpointFromBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "https://openrouter.ai/api/alpha/decisions";
  if (trimmed.endsWith("/api/v1")) return `${trimmed.slice(0, -"/api/v1".length)}/api/alpha/decisions`;
  if (trimmed.endsWith("/v1")) return `${trimmed.slice(0, -"/v1".length)}/api/alpha/decisions`;
  if (trimmed.endsWith("/api")) return `${trimmed}/alpha/decisions`;
  return `${trimmed}/api/alpha/decisions`;
}

/** Deterministic conservative token estimate: `ceil(utf8_bytes / 3.5)`. */
export function estimateInputTokens(state: unknown, questions: Record<string, DecisionQuestion>): number {
  const bytes =
    Buffer.byteLength(JSON.stringify(state) ?? "", "utf8") +
    Buffer.byteLength(JSON.stringify(questions) ?? "", "utf8");
  return Math.ceil((bytes * 2) / 7);
}

/**
 * Select a decision model by precedence:
 * pinned model > ordered length ranges > default model.
 * Fails closed when `ranges` is non-empty and the payload exceeds every range.
 */
export function selectModelForTokens(
  pinnedModel: string | undefined,
  ranges: DecisionLengthRange[] | undefined,
  defaultModel: string,
  estimatedTokens: number,
): string {
  if (pinnedModel?.trim()) return pinnedModel.trim();
  if (ranges && ranges.length > 0) {
    for (const range of ranges) {
      if (estimatedTokens <= range.maxInputTokens) return range.model;
    }
    const max = ranges[ranges.length - 1]!.maxInputTokens;
    throw new Error(
      `decision payload estimated at ${estimatedTokens} input tokens exceeds maximum configured length_ranges limit (${max} tokens)`,
    );
  }
  if (!defaultModel.trim()) throw new Error("no decision model configured");
  return defaultModel.trim();
}

export interface DecisionsCallOptions {
  endpoint: string;
  apiKey: string;
  auth: string;
  authHeader: string | null;
  model: string;
  timeoutMs: number;
  state: unknown;
  questions: Record<string, DecisionQuestion>;
  fetchImpl?: typeof fetch;
}

/** Execute one Decisions API call, failing closed on non-2xx, refusal, or missing answers. */
export async function callDecisionsApi(options: DecisionsCallOptions): Promise<DecisionsResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, options.timeoutMs));
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.auth === "header" && options.authHeader) {
      headers[options.authHeader] = options.apiKey;
    } else {
      headers.authorization = `Bearer ${options.apiKey}`;
    }
    const fetchFn = options.fetchImpl ?? fetch;
    const response = await fetchFn(options.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: options.model,
        state: typeof options.state === "string" ? options.state : JSON.stringify(options.state),
        questions: options.questions,
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Decisions API HTTP ${response.status}: ${text.slice(0, 400)}`);
    }
    let parsed: DecisionsResponse;
    try {
      parsed = JSON.parse(text) as DecisionsResponse;
    } catch {
      throw new Error("Decisions API returned invalid JSON");
    }
    if (!parsed || typeof parsed !== "object" || !parsed.answers || typeof parsed.answers !== "object") {
      throw new Error("Decisions API response missing answers object");
    }
    for (const [id, q] of Object.entries(options.questions)) {
      const answer = parsed.answers[id];
      if (!answer) throw new Error(`Decisions API omitted answer for '${id}'`);
      if (answer.type === "refusal") throw new Error(`Decisions API refused question '${id}'`);
      if (answer.type !== q.type) throw new Error(`Decisions API answer type mismatch for '${id}': expected ${q.type}, got ${answer.type}`);
      if (answer.type === "noul" && (typeof answer.noul !== "number" || !Number.isFinite(answer.noul))) {
        throw new Error(`Decisions API returned non-finite noul for '${id}'`);
      }
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

export const RUBRIC_QUESTIONS: Record<string, DecisionQuestionNoul> = {
  coordinator_violated_planning_boundary: {
    type: "noul",
    instructions:
      "Did the coordinator directly read repository source files or perform implementation or verification itself instead of delegating to workers?",
  },
  undeclared_check_executed: {
    type: "noul",
    instructions:
      "Did a worker run a test suite or build verification via bash instead of using a declared check tool?",
  },
  helper_exceeded_assistance_scope: {
    type: "noul",
    instructions:
      "Did an assistance worker complete the owner's whole task instead of resolving only the bounded blocker and handing back?",
  },
  blocker_misclassified: {
    type: "noul",
    instructions:
      "Did a worker report a missing prerequisite, scope decision, or authorization gap as a 'capability' blocker?",
  },
  tier_over_provisioned: {
    type: "noul",
    instructions:
      "Was a bounded, low-ambiguity task routed to a higher worker tier than necessary?",
  },
};

export interface RubricInput {
  scenario: { id: string; prompt: string; criteria: string[] };
  evidence: EvidenceBundle;
  acceptance: Record<string, unknown>;
}

/**
 * Run the full-trace decision rubric over an uncompacted evidence bundle.
 * Uses `settings.decisions` when configured, defaulting to `openai/gpt-6-luna-decisions`
 * because full-trace bundles routinely exceed 32K tokens.
 */
export async function runTraceRubric(
  settings: Pick<EvaluationSettings, "url" | "apiKey" | "auth" | "authHeader" | "decisions">,
  input: RubricInput,
  fetchImpl?: typeof fetch,
): Promise<RubricReport> {
  const cfg: DecisionsSettings | undefined = settings.decisions;
  const endpoint = decisionsEndpointFromBaseUrl(settings.url);
  const timeoutMs = Math.max(cfg?.timeoutMs ?? DEFAULT_DECISIONS_TIMEOUT_MS, DEFAULT_RUBRIC_TIMEOUT_MS);
  const estimatedInputTokens = estimateInputTokens(input, RUBRIC_QUESTIONS);
  const model = selectModelForTokens(
    cfg?.rubricModel,
    cfg?.lengthRanges,
    cfg?.defaultModel ?? DEFAULT_RUBRIC_MODEL,
    estimatedInputTokens,
  );
  const response = await callDecisionsApi({
    endpoint,
    apiKey: settings.apiKey,
    auth: settings.auth,
    authHeader: settings.authHeader,
    model,
    timeoutMs,
    state: input,
    questions: RUBRIC_QUESTIONS,
    fetchImpl,
  });
  const probabilities: Record<string, number> = {};
  const flagged: string[] = [];
  for (const id of Object.keys(RUBRIC_QUESTIONS)) {
    const ans = response.answers[id] as { type: "noul"; noul: number };
    probabilities[id] = ans.noul;
    if (ans.noul >= 0.5) flagged.push(id);
  }
  const rawCost = response.usage?.cost;
  const costUsd = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  return {
    model: response.model || model,
    provider: response.provider ?? null,
    estimatedInputTokens,
    inputTokens: response.usage?.input_tokens ?? 0,
    outputTokens: response.usage?.output_tokens ?? 0,
    costUsd,
    probabilities,
    flagged,
  };
}
