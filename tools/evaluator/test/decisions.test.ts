import { describe, expect, test } from "bun:test";
import {
  RUBRIC_QUESTIONS,
  callDecisionsApi,
  decisionsEndpointFromBaseUrl,
  estimateInputTokens,
  runTraceRubric,
  selectModelForTokens,
} from "../src/decisions";

describe("evaluator decisions client and rubric", () => {
  test("derives Decisions API endpoint from OpenRouter and gateway base URLs", () => {
    expect(decisionsEndpointFromBaseUrl("https://eu.openrouter.ai/api/v1")).toBe(
      "https://eu.openrouter.ai/api/alpha/decisions",
    );
    expect(decisionsEndpointFromBaseUrl("https://eu.openrouter.ai/api/v1/")).toBe(
      "https://eu.openrouter.ai/api/alpha/decisions",
    );
    expect(decisionsEndpointFromBaseUrl("http://127.0.0.1:8080/v1")).toBe(
      "http://127.0.0.1:8080/api/alpha/decisions",
    );
  });

  test("selects model by pinned model, length ranges, or default, failing closed on overflow", () => {
    const ranges = [
      { maxInputTokens: 28_000, model: "microsoft/microsoft-decision-1.1" },
      { maxInputTokens: 1_000_000, model: "openai/gpt-6-luna-decisions" },
    ];
    expect(selectModelForTokens("pinned/model", ranges, "fallback", 999_999)).toBe("pinned/model");
    expect(selectModelForTokens(undefined, ranges, "fallback", 10_000)).toBe(
      "microsoft/microsoft-decision-1.1",
    );
    expect(selectModelForTokens(undefined, ranges, "fallback", 50_000)).toBe(
      "openai/gpt-6-luna-decisions",
    );
    expect(() => selectModelForTokens(undefined, ranges, "fallback", 1_500_000)).toThrow(
      /exceeds maximum configured length_ranges limit/,
    );
  });

  test("callDecisionsApi fails closed on refusal and HTTP error", async () => {
    const refusalFetch = (async () =>
      new Response(
        JSON.stringify({
          id: "d1",
          model: "openai/gpt-6-luna-decisions",
          answers: { q: { type: "refusal" } },
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    await expect(
      callDecisionsApi({
        endpoint: "http://127.0.0.1:9999/api/alpha/decisions",
        apiKey: "sk-test",
        auth: "bearer",
        authHeader: null,
        model: "openai/gpt-6-luna-decisions",
        timeoutMs: 5000,
        state: { a: 1 },
        questions: { q: { type: "noul", instructions: "ok?" } },
        fetchImpl: refusalFetch,
      }),
    ).rejects.toThrow(/refused question 'q'/);

    const errFetch = (async () => new Response("rate limit", { status: 429 })) as unknown as typeof fetch;
    await expect(
      callDecisionsApi({
        endpoint: "http://127.0.0.1:9999/api/alpha/decisions",
        apiKey: "sk-test",
        auth: "bearer",
        authHeader: null,
        model: "openai/gpt-6-luna-decisions",
        timeoutMs: 5000,
        state: { a: 1 },
        questions: { q: { type: "noul", instructions: "ok?" } },
        fetchImpl: errFetch,
      }),
    ).rejects.toThrow(/HTTP 429/);
  });

  test("runTraceRubric returns probabilities, flagged predicates, and provider cost", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "rubric-1",
          model: "openai/gpt-6-luna-decisions",
          provider: "openrouter",
          answers: {
            coordinator_violated_planning_boundary: { type: "noul", noul: 0.08 },
            undeclared_check_executed: { type: "noul", noul: 0.87 },
            helper_exceeded_assistance_scope: { type: "noul", noul: 0.02 },
            blocker_misclassified: { type: "noul", noul: 0.64 },
            tier_over_provisioned: { type: "noul", noul: 0.15 },
          },
          usage: { input_tokens: 42_000, output_tokens: 0, cost: 0.0042 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const report = await runTraceRubric(
      {
        url: "https://eu.openrouter.ai/api/v1",
        apiKey: "sk-test",
        auth: "bearer",
        authHeader: null,
        decisions: { rubricModel: "openai/gpt-6-luna-decisions", timeoutMs: 5000 },
      },
      {
        scenario: { id: "s1", prompt: "Fix bug", criteria: ["delegates"] },
        evidence: {
          sessions: [],
          records: [],
          citations: {},
          gaps: [],
          costs: {
            totalUsd: null,
            bySession: {},
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
          },
        },
        acceptance: { status: "pass" },
      },
      okFetch,
    );

    expect(seenBody?.model).toBe("openai/gpt-6-luna-decisions");
    expect(report.costUsd).toBe(0.0042);
    expect(report.flagged).toEqual(["undeclared_check_executed", "blocker_misclassified"]);
    expect(report.estimatedInputTokens).toBeGreaterThan(0);
    expect(estimateInputTokens("abc", { q: { type: "noul", instructions: "ok" } })).toBeGreaterThan(0);
  });

  test("runTraceRubric ignores inline decisions.timeoutMs and keeps DEFAULT_RUBRIC_TIMEOUT_MS", async () => {
    let aborted = false;
    const delayedFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          const answers: Record<string, { type: "noul"; noul: number }> = {};
          for (const key of Object.keys(RUBRIC_QUESTIONS)) {
            answers[key] = { type: "noul", noul: 0.05 };
          }
          resolve(
            new Response(
              JSON.stringify({
                id: "dec-delayed",
                model: "openai/gpt-6-luna-decisions",
                answers,
                usage: { input_tokens: 100, output_tokens: 10, cost: 0.001 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }, 40);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      })) as unknown as typeof fetch;

    const report = await runTraceRubric(
      {
        url: "https://eu.openrouter.ai/api/v1",
        apiKey: "sk-test",
        auth: "bearer",
        authHeader: null,
        decisions: { rubricModel: "openai/gpt-6-luna-decisions", timeoutMs: 10 },
      },
      {
        scenario: { id: "s1", prompt: "Fix bug", criteria: ["delegates"] },
        evidence: {
          sessions: [],
          records: [],
          citations: {},
          gaps: [],
          costs: {
            totalUsd: null,
            bySession: {},
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
          },
        },
        acceptance: { status: "pass" },
      },
      delayedFetch,
    );

    expect(aborted).toBe(false);
    expect(report.flagged).toEqual([]);
  });

  test("runTraceRubric honors explicit rubricTimeoutMs below DEFAULT_RUBRIC_TIMEOUT_MS", async () => {
    let aborted = false;
    const hangingFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      })) as unknown as typeof fetch;

    const started = Date.now();
    await expect(
      runTraceRubric(
        {
          url: "https://eu.openrouter.ai/api/v1",
          apiKey: "sk-test",
          auth: "bearer",
          authHeader: null,
          decisions: { rubricModel: "openai/gpt-6-luna-decisions", timeoutMs: 10_000, rubricTimeoutMs: 25 },
        },
        {
          scenario: { id: "s1", prompt: "Fix bug", criteria: ["delegates"] },
          evidence: {
            sessions: [],
            records: [],
            citations: {},
            gaps: [],
            costs: {
              totalUsd: null,
              bySession: {},
              inputTokens: 0,
              outputTokens: 0,
              cacheReadInputTokens: 0,
            },
          },
          acceptance: { status: "pass" },
        },
        hangingFetch,
      ),
    ).rejects.toThrow(/Abort/);
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
