import { describe, expect, test } from "bun:test";
import { JcodeClient } from "@1jehuang/jcode-sdk";
import { buildJudgeInput, JudgeReviewError, runJudge, validateReview } from "../src/judge";
import type { EvidenceBundle, Finding } from "../src/types";

const finding: Finding = { severity: "medium", category: "patch", text: "A possible issue", fix_target: "patches/example", citations: ["session:s:message:m"] };


test("runs the SDK structured protocol over a mock transport", async () => {
  let listener: (chunk: string) => void = () => {};
  const requests: Record<string, unknown>[] = [];
  let invalid = false;
  const send = (frame: object) => listener(JSON.stringify({ v: 1, ...frame }) + "\n");
  const transport = {
    onData: (fn: (chunk: string | Buffer) => void) => { listener = fn; },
    onClose: (_fn: (error?: Error) => void) => {},
    close: () => {},
    write: (data: string) => {
      const request = JSON.parse(data) as Record<string, unknown>;
      requests.push(request);
      queueMicrotask(() => {
        if (request.req === "hello") send({ reply_to: request.id, ev: "hello_ok", server: "mock", capabilities: ["session_tools"] });
        else if (request.req === "create_session") send({ reply_to: request.id, ev: "attached", session: { session_id: "judge" } });
        else if (request.req === "send_message") {
          send({ ev: "message_accepted", session_id: "judge" });
          send({ ev: "text_delta", session_id: "judge", text: invalid ? "not JSON" : JSON.stringify({ findings: [finding] }) });
          send({ ev: "turn_done", session_id: "judge" });
        } else send({ reply_to: request.id, ev: "ok" });
      });
    },
  };
  const client = await JcodeClient.connect({ transport });
  try {
    expect(await runJudge(client, "/workspace", "model", undefined, {}, { "session:s:message:m": {} }, 1000)).toEqual({ findings: [finding] });
    expect(requests.find(request => request.req === "configure_tools")).toMatchObject({ session_id: "judge", tools: { enabled: [] } });
    invalid = true;
    const before = requests.filter(request => request.req === "send_message").length;
    await expect(runJudge(client, "/workspace", "model", undefined, {}, {}, 1000)).rejects.toThrow();
    // The SDK spends its one schema retry before the review can be validated.
    expect(requests.filter(request => request.req === "send_message").length - before).toBe(2);
  } finally { await client.close(); }
});
describe("diagnostic judge", () => {
  test("creates a toolless session and uses structured output with registered citations", async () => {
    const calls: unknown[][] = [];
    const client = {
      createSession: async (...args: unknown[]) => { calls.push(["create", ...args]); return { session_id: "judge" }; },
      setModel: async (...args: unknown[]) => { calls.push(["model", ...args]); },
      setReasoningEffort: async (...args: unknown[]) => { calls.push(["effort", ...args]); },
      runStructured: async (...args: unknown[]) => { calls.push(["run", ...args]); return { data: { findings: [finding] } }; },
    } as unknown as JcodeClient;
    const citations = { "session:s:message:m": { content: "evidence" } };
    expect(await runJudge(client, "/workspace", "provider:model", "high", { scenario: "test" }, citations, 1000)).toEqual({ findings: [finding] });
    expect(calls[0]?.[1]).toMatchObject({ workingDir: "/workspace", tools: { enabled: [] } });
    expect(calls[1]).toEqual(["model", "judge", "provider:model"]);
    expect(calls[2]).toEqual(["effort", "judge", "high"]);
    expect(JSON.parse(calls[3]?.[2] as string)).toEqual({ scenario: "test" });
    expect(calls[3]?.[3]).toMatchObject({ schema: { additionalProperties: false } });
  });

  test("buildJudgeInput deduplicates citations, snapshots, policies, and tools and compacts oversized fields within budget", () => {
    const bigToolOutput = "HEAD_" + "x".repeat(6000) + "_TAIL";
    const repeatedWorkers = "w".repeat(5000);
    const policy = { name: "routine", delegation: { output_guard: { max_bytes: 16384 } } };
    const coordMsg = { id: "cm1", role: "assistant", content: [{ type: "text", text: "delegating" }] };
    const workerMsg = {
      id: "wm1",
      role: "user",
      content: [
        { type: "reasoning", text: "r".repeat(2500) },
        { type: "tool_result", tool_use_id: "t1", content: bigToolOutput },
      ],
    };
    const record = {
      citation: "dispatch:task-1",
      principal: "coord",
      owner_session_id: "worker-1",
      input: { task_id: "task-1", worker: "routine" },
      snapshot: { model: "m", effort: "low", instructions: "do it", policy, available_workers: repeatedWorkers, blueprint_input_schema: { type: "object" }, blueprint_output_schema: { type: "object" } },
      actors: [
        { session_id: "worker-1", purpose: "owner", snapshot: { model: "m", effort: "low", policy, available_workers: repeatedWorkers } },
      ],
      task: { assignment: { task_id: "task-1", session: "worker-1" } },
    };
    const evidence: EvidenceBundle = {
      sessions: [
        { id: "coord", history: [{ role: "assistant", content: "duplicate history" }], tools: [{ name: "dispatch_task", parameters: { type: "object" } }], persisted: { id: "coord", parent_id: null, messages: [coordMsg], env_snapshots: [{ PATH: "/bin" }] } },
        { id: "worker-1", history: [], tools: [], persisted: { id: "worker-1", parent_id: "coord", worker_blueprint_policy: policy, messages: [workerMsg], env_snapshots: [{ PATH: "/bin" }] } },
      ],
      records: [record],
      citations: {
        "session:coord": { id: "coord" },
        "session:coord:message:cm1": coordMsg,
        "session:coord:journal:1": { append_messages: [coordMsg] },
        "session:worker-1": { id: "worker-1" },
        "session:worker-1:message:wm1": workerMsg,
        "dispatch:task-1": record,
        "blueprint:coordinator": "coordinator blueprint",
      },
      gaps: [],
      costs: { totalUsd: 0.01, bySession: { coord: 0.01 }, inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 },
    };

    const { payload, citations } = buildJudgeInput({
      scenario: { id: "s1", prompt: "solve", criteria: ["check"] },
      conversation: [{ role: "user", content: "solve" }],
      initialTools: [{ name: "dispatch_task", parameters: { type: "object" } }],
      acceptance: { status: "pass", stdout: "ok" },
      acceptanceChecks: [{ status: "pass", stdout: "ok" }],
      diff: { diff: { stdout: "+line" }, status: { stdout: "M a.py" } },
      evidence,
      deterministic: [],
    });

    const serialized = JSON.stringify(payload);
    // Citations map is not duplicated into payload; journal citations are omitted.
    expect(payload).not.toHaveProperty("citations");
    expect(Object.keys(citations).sort()).toEqual([
      "blueprint:coordinator",
      "dispatch:task-1",
      "session:coord",
      "session:coord:message:cm1",
      "session:worker-1",
      "session:worker-1:message:wm1",
    ]);
    // Repeated dispatch snapshot blobs and env_snapshots are stripped; policy appears once.
    expect(serialized).not.toContain(repeatedWorkers);
    expect(serialized).not.toContain("duplicate history");
    expect(serialized).not.toContain("env_snapshots");
    expect(payload.workerPolicies).toEqual({ routine: policy });
    expect(payload.initialTools).toEqual(["dispatch_task"]);
    // Oversized tool_result preserves head and tail with truncation marker.
    expect(serialized).toContain("HEAD_");
    expect(serialized).toContain("_TAIL");
    expect(serialized).toContain("...[truncated ");
    expect(payload.compaction).toMatchObject({ level: 0 });

    // Tight byte budget escalates compaction tier (drops reasoning, compacts worker messages).
    const tight = buildJudgeInput({
      scenario: { id: "s1", prompt: "solve", criteria: ["check"] },
      conversation: [{ role: "user", content: "solve" }],
      initialTools: [{ name: "dispatch_task" }],
      acceptance: { status: "pass" },
      acceptanceChecks: [],
      diff: null,
      evidence,
      deterministic: [],
    }, { maxBytes: 1500 });
    expect((tight.payload.compaction as { level: number; droppedReasoningBlocks: number }).level).toBeGreaterThan(0);
    expect((tight.payload.compaction as { droppedReasoningBlocks: number }).droppedReasoningBlocks).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(tight.payload), "utf8")).toBeLessThan(Buffer.byteLength(serialized, "utf8"));
  });

  test("rejects invented, duplicate, empty and malformed findings", () => {
    const refs = { "session:s:message:m": {} };
    for (const changes of [{ citations: ["toString"] }, { citations: [] }, { citations: [finding.citations[0], finding.citations[0]] }, { text: "  " }, { category: "other" }, { extra: true }]) {
      expect(() => validateReview({ findings: [{ ...finding, ...changes }] }, refs)).toThrow();
    }
    expect(() => validateReview({ findings: [], extra: true }, refs)).toThrow();
  });

  test("names the failing finding index and exact defect", () => {
    const refs = { "session:s:message:m": {} };
    expect(() => validateReview({ findings: [finding, { ...finding, citations: ["session:s:message:nope"] }] }, refs))
      .toThrow('Invalid judge finding at index 1: unknown citation IDs "session:s:message:nope" (not among the supplied citation IDs)');
    expect(() => validateReview({ findings: [{ ...finding, citations: ["session:s:message:m", "session:s:message:m"] }] }, refs))
      .toThrow('Invalid judge finding at index 0: duplicate citations "session:s:message:m"');
    expect(() => validateReview({ findings: [{ ...finding, severity: "severe" }] }, refs))
      .toThrow('Invalid judge finding at index 0: invalid severity "severe" (expected one of low, medium, high, critical)');
    expect(() => validateReview({ findings: [{ ...finding, fix_target: " " }] }, refs))
      .toThrow('Invalid judge finding at index 0: "fix_target" must not be blank');
    expect(() => validateReview({ findings: [{ ...finding, extra: true }] }, refs))
      .toThrow("Invalid judge finding at index 0: unexpected keys extra");
    expect(() => validateReview({ findings: [], citations: {} }, refs))
      .toThrow('Invalid judge review: unexpected root keys citations (only "findings" is allowed)');
  });

  test("corrects an invalid citation on one bounded turn", async () => {
    const calls: unknown[][] = [];
    const reviews = [{ findings: [{ ...finding, citations: ["invented:ref"] }] }, { findings: [finding] }];
    const client = {
      createSession: async () => ({ session_id: "judge" }),
      setModel: async () => {},
      runStructured: async (...args: unknown[]) => { calls.push(args); return { data: reviews[calls.length - 1] }; },
    } as unknown as JcodeClient;
    const citations = { "session:s:message:m": { content: "evidence" } };
    expect(await runJudge(client, "/workspace", "model", undefined, { scenario: "test" }, citations, 1000)).toEqual({ findings: [finding] });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[2]).toMatchObject({ maxRetries: 1 });
    expect(calls[1]?.[2]).toMatchObject({ maxRetries: 0 });
    expect(calls[1]?.[1] as string).toContain('unknown citation IDs "invented:ref"');
    expect(calls[1]?.[1] as string).toContain('"session:s:message:m"');
  });

  test("fails after the correction turn with the rejected review attached", async () => {
    const rejected = { findings: [{ ...finding, citations: ["invented:ref"] }] };
    const calls: unknown[][] = [];
    const client = {
      createSession: async () => ({ session_id: "judge" }),
      setModel: async () => {},
      runStructured: async (...args: unknown[]) => { calls.push(args); return { data: rejected }; },
    } as unknown as JcodeClient;
    const failure = await runJudge(client, "/workspace", "model", undefined, {}, {}, 1000).catch((error: unknown) => error);
    expect(calls).toHaveLength(2);
    expect(failure).toBeInstanceOf(JudgeReviewError);
    expect((failure as JudgeReviewError).message).toContain('Invalid judge finding at index 0: unknown citation IDs "invented:ref"');
    expect((failure as JudgeReviewError).rawReview).toEqual(rejected);
  });

  test("cancels a timed out judge turn", async () => {
    let cancelled = "";
    const client = {
      createSession: async () => ({ session_id: "judge" }),
      setModel: async () => {},
      runStructured: () => Promise.withResolvers().promise,
      cancel: async (id: string) => { cancelled = id; },
    } as unknown as JcodeClient;
    await expect(runJudge(client, "/workspace", "model", undefined, {}, {}, 5)).rejects.toThrow("timed out");
    expect(cancelled).toBe("judge");
  });
});
