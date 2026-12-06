import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeReport } from "../src/report";

test("writes owner-only redacted reports retaining findings, gaps and provider costs", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-report-"));
  try {
    const secret = "provider-key/secret";
    const encoded = Buffer.from(secret).toString("base64");
    const result = { findings: [{ text: `finding ${secret}`, citations: ["session:s"] }], gaps: [`missing ${encoded}`], costs: { totalUsd: 1.25, bySession: { s: 1.25 } }, [secret]: "hidden" };
    await writeReport(root, result, [secret]);
    for (const name of ["summary.json", "report.md"]) {
      const path = join(root, name);
      const text = await readFile(path, "utf8");
      expect(text).not.toContain(secret);
      expect(text).not.toContain(encoded);
      expect(text).toContain("[REDACTED]");
      expect(text).toContain("1.25");
      expect(text).toContain("missing");
      expect(text).toContain("finding");
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    const summary = JSON.parse(await readFile(join(root, "summary.json"), "utf8"));
    expect(summary.costs.bySession.s).toBe(1.25);
    expect(summary["[REDACTED]"]).toBe("hidden");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("renders a concise Markdown summary instead of dumping raw transcripts and events", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-report-md-"));
  try {
    const bigPayload = "x".repeat(50_000);
    const scenario = {
      id: "extraction",
      execution: { status: "completed", error: null, termination: "accepted" },
      acceptance: { status: "pass", command: ["python3", "-m", "unittest"] },
      acceptanceChecks: [{ status: "fail" }, { status: "pass" }],
      events: [{ ev: "runtime_info", blob: bigPayload }],
      findings: [],
      review: {
        findings: [{
          severity: "medium",
          category: "plugin",
          text: "First verification lacked checks.",
          fix_target: "dispatch preflight",
          citations: ["dispatch:verify"],
        }],
      },
      reviewError: null,
      reviewSkipped: null,
      evidence: {
        sessions: [{
          id: "coord-1",
          persisted: {
            parent_id: null,
            messages: [{ id: "m1", content: [{ type: "text", text: bigPayload }], token_usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 800 } }],
          },
        }],
        records: [],
        citations: { "dispatch:verify": { blob: bigPayload } },
        gaps: ["SDK tools unavailable for worker"],
        costs: { totalUsd: null, bySession: { "coord-1": null }, inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 800 },
      },
    };
    await writeReport(root, { scenarios: [scenario], skippedScenarios: ["other"] }, []);
    const markdown = await readFile(join(root, "report.md"), "utf8");
    expect(markdown).not.toContain(bigPayload);
    expect(markdown).toContain("extraction");
    expect(markdown).toContain("First verification lacked checks.");
    expect(markdown).toContain("`dispatch:verify`");
    expect(markdown).toContain("Provider-reported cost: unknown");
    expect(markdown).toContain("SDK tools unavailable for worker");
    expect(markdown).toContain("Skipped scenarios: `other`");
    expect(markdown).toContain("`summary.json`");
    expect(markdown.length).toBeLessThan(3000);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("report uses journal-backed per-session tokens and avoids mislabeling missing-snapshot or child sessions as coordinator", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-report-roles-"));
  try {
    const result = {
      id: "compaction-and-roles",
      evidence: {
        sessions: [
          {
            id: "coord-1",
            persisted: {
              parent_id: null,
              messages: [{ id: "m2", token_usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 } }],
            },
          },
          {
            id: "child-via-listing",
            persisted: {
              listing: { session_id: "child-via-listing", parent_session_id: "coord-1" },
              messages: [],
            },
          },
          {
            id: "missing-snapshot",
            persisted: undefined,
          },
        ],
        records: [],
        citations: {},
        gaps: [],
        costs: {
          totalUsd: 0.25,
          bySession: { "coord-1": 0.2, "child-via-listing": 0.05, "missing-snapshot": 0 },
          tokensBySession: {
            "coord-1": { inputTokens: 1500, outputTokens: 250, cacheReadInputTokens: 700 },
            "child-via-listing": { inputTokens: 300, outputTokens: 40, cacheReadInputTokens: 0 },
            "missing-snapshot": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
          },
          inputTokens: 1800,
          outputTokens: 290,
          cacheReadInputTokens: 700,
        },
      },
    };
    await writeReport(root, result, []);
    const markdown = await readFile(join(root, "report.md"), "utf8");
    expect(markdown).toContain("| `coord-1` | coordinator | 1 | 1,500 | 250 | 700 | $0.2 |");
    expect(markdown).toContain("| `child-via-listing` | unknown | 0 | 300 | 40 | 0 | $0.05 |");
    expect(markdown).toContain("| `missing-snapshot` | unknown | 0 | 0 | 0 | 0 | $0 |");
  } finally { await rm(root, { recursive: true, force: true }); }
});
