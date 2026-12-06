import { join } from "node:path";
import { atomicWrite } from "../../catalog/src/primitives";
import { Redactor } from "./redaction";

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : undefined;
const asList = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const asStr = (v: unknown): string | undefined => typeof v === "string" && v.length > 0 ? v : undefined;

function cell(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatUsd(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}` : "unknown";
}

function formatInt(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "unknown";
}

function renderFindings(items: unknown[], lines: string[]): void {
  if (!items.length) { lines.push("None."); return; }
  for (const [index, raw] of items.entries()) {
    const f = asObj(raw);
    if (!f) { lines.push(`${index + 1}. ${String(raw)}`); continue; }
    const header = [asStr(f.severity), asStr(f.category)].filter(Boolean).join(" / ");
    const prefix = header ? `[${header}] ` : "";
    const target = asStr(f.fix_target) ? ` (target: \`${f.fix_target}\`)` : "";
    lines.push(`${index + 1}. ${prefix}${asStr(f.text) ?? ""}${target}`);
    const refs = asList(f.citations).filter((c): c is string => typeof c === "string" && c.length > 0);
    if (refs.length) lines.push(`   - Citations: ${refs.map(r => `\`${r}\``).join(", ")}`);
  }
}

function renderScenarioSection(result: Obj, headingLevel: number): string[] {
  const h = "#".repeat(headingLevel);
  const hSub = "#".repeat(headingLevel + 1);
  const lines: string[] = [];
  const id = asStr(result.id);
  lines.push(id ? `${h} ${headingLevel === 1 ? `Evaluation report: ${id}` : id}` : `${h} Evaluation report`);
  lines.push("");

  const execution = asObj(result.execution);
  const acceptance = asObj(result.acceptance);
  const checks = asList(result.acceptanceChecks);
  const review = asObj(result.review);
  const reviewFindings = asList(review?.findings);
  const detFindings = asList(result.findings);
  const evidence = asObj(result.evidence);
  const costs = asObj(evidence?.costs ?? result.costs);
  const gaps = asList(evidence?.gaps ?? result.gaps);

  const overview: string[] = [];
  if (execution) {
    const err = asStr(execution.error) ? ` (${execution.error})` : "";
    const term = asStr(execution.termination) ? `, termination: \`${execution.termination}\`` : "";
    overview.push(`- Execution: \`${execution.status ?? "unknown"}\`${term}${err}`);
  }
  if (acceptance) {
    const attempts = checks.length ? ` (${checks.length} attempt${checks.length === 1 ? "" : "s"})` : "";
    const cmd = Array.isArray(acceptance.command) ? ` — \`${acceptance.command.join(" ")}\`` : "";
    overview.push(`- Acceptance: \`${acceptance.status ?? "unknown"}\`${attempts}${cmd}`);
  }
  if (result.reviewError !== undefined || result.reviewSkipped !== undefined || review) {
    const judgeStatus = asStr(result.reviewError)
      ? `error (${result.reviewError})`
      : asStr(result.reviewSkipped)
        ? `skipped (${result.reviewSkipped})`
        : `completed (${reviewFindings.length} finding${reviewFindings.length === 1 ? "" : "s"})`;
    overview.push(`- Judge: ${judgeStatus}`);
  }
  if (overview.length) lines.push(...overview, "");

  if (costs) {
    lines.push(`${hSub} Tokens and cost`, "");
    const parts = [`Provider-reported cost: ${formatUsd(costs.totalUsd)}`];
    if (typeof costs.inputTokens === "number") parts.push(`input: ${formatInt(costs.inputTokens)}`);
    if (typeof costs.outputTokens === "number") parts.push(`output: ${formatInt(costs.outputTokens)}`);
    if (typeof costs.cacheReadInputTokens === "number") parts.push(`cache read: ${formatInt(costs.cacheReadInputTokens)}`);
    lines.push(`- ${parts.join(" | ")}`);
    const bySession = asObj(costs.bySession);
    const tokensBySession = asObj(costs.tokensBySession);
    const sessions = asList(evidence?.sessions);
    if (sessions.length) {
      lines.push("", "| Session | Role | Messages | Input | Output | Cache read | Cost (USD) |", "| --- | --- | ---: | ---: | ---: | ---: | ---: |");
      for (const raw of sessions) {
        const s = asObj(raw);
        const sid = asStr(s?.id);
        if (!s || !sid) continue;
        const pers = asObj(s.persisted);
        const policy = asObj(pers?.worker_blueprint_policy);
        const listing = asObj(pers?.listing);
        const role = asStr(policy?.name) ?? (!!pers && !policy && pers.parent_id == null && listing?.parent_session_id == null ? "coordinator" : "unknown");
        const msgs = asList(pers?.messages);
        const recorded = asObj(tokensBySession?.[sid]);
        let inp = 0, out = 0, cache = 0;
        if (recorded) {
          if (typeof recorded.inputTokens === "number") inp = recorded.inputTokens;
          if (typeof recorded.outputTokens === "number") out = recorded.outputTokens;
          if (typeof recorded.cacheReadInputTokens === "number") cache = recorded.cacheReadInputTokens;
        } else {
          for (const m of msgs) {
            const u = asObj(asObj(m)?.token_usage);
            if (typeof u?.input_tokens === "number") inp += u.input_tokens;
            if (typeof u?.output_tokens === "number") out += u.output_tokens;
            if (typeof u?.cache_read_input_tokens === "number") cache += u.cache_read_input_tokens;
          }
        }
        lines.push(`| \`${cell(sid)}\` | ${cell(role)} | ${msgs.length} | ${formatInt(inp)} | ${formatInt(out)} | ${formatInt(cache)} | ${formatUsd(bySession?.[sid])} |`);
      }
    } else if (bySession && Object.keys(bySession).length) {
      for (const [sid, value] of Object.entries(bySession)) {
        lines.push(`- \`${sid}\`: ${formatUsd(value)}`);
      }
    }
    lines.push("");
  }

  if (review || result.reviewError !== undefined || result.reviewSkipped !== undefined) {
    lines.push(`${hSub} Judge findings`, "");
    if (asStr(result.reviewError)) lines.push(`Review failed: ${result.reviewError}`);
    else if (asStr(result.reviewSkipped)) lines.push(`Skipped: ${result.reviewSkipped}`);
    else renderFindings(reviewFindings, lines);
    lines.push("");
  }

  if (detFindings.length || result.findings !== undefined) {
    lines.push(`${hSub} Deterministic findings`, "");
    renderFindings(detFindings, lines);
    lines.push("");
  }

  const rubric = asObj(result.rubric);
  const rubricError = asStr(result.rubricError);
  if (rubric || rubricError) {
    lines.push(`${hSub} Decision rubric`, "");
    if (rubricError) {
      lines.push(`Rubric failed: ${rubricError}`);
    } else if (rubric) {
      const model = asStr(rubric.model) ?? "unknown";
      const cost = formatUsd(rubric.costUsd);
      const flagged = asList(rubric.flagged).filter((k): k is string => typeof k === "string");
      lines.push(`- Model: \`${cell(model)}\` | Cost: ${cost} | Flagged (>= 0.5): ${flagged.length ? flagged.map(k => `\`${k}\``).join(", ") : "none"}`);
      const probs = asObj(rubric.probabilities);
      if (probs && Object.keys(probs).length) {
        lines.push("", "| Predicate | Probability | Flagged |", "| --- | ---: | --- |");
        for (const [key, val] of Object.entries(probs)) {
          const p = typeof val === "number" && Number.isFinite(val) ? val : null;
          lines.push(`| \`${cell(key)}\` | ${p === null ? "unknown" : p.toFixed(3)} | ${p !== null && p >= 0.5 ? "yes" : "no"} |`);
        }
      }
    }
    lines.push("");
  }

  if (gaps.length || evidence?.gaps !== undefined || result.gaps !== undefined) {
    lines.push(`${hSub} Evidence gaps (${gaps.length})`, "");
    if (!gaps.length) lines.push("None.");
    else for (const g of gaps) lines.push(`- ${String(g)}`);
    lines.push("");
  }

  return lines;
}

export function renderMarkdownReport(sanitized: unknown): string {
  const root = asObj(sanitized);
  if (!root) return `# Evaluation report\n\nFull JSON result is in \`summary.json\`.\n`;

  if (Array.isArray(root.scenarios)) {
    const lines: string[] = ["# Evaluation report", ""];
    if (root.scenarios.length) {
      lines.push("| Scenario | Execution | Acceptance | Judge | Findings | Gaps | Cost (USD) |", "| --- | --- | --- | --- | ---: | ---: | ---: |");
      for (const raw of root.scenarios) {
        const s = asObj(raw);
        if (!s) continue;
        const exec = asObj(s.execution)?.status ?? "unknown";
        const acc = asObj(s.acceptance)?.status ?? "unknown";
        const judge = asStr(s.reviewError) ? "error" : asStr(s.reviewSkipped) ? "skipped" : s.review ? "ok" : "none";
        const findingCount = asList(asObj(s.review)?.findings).length + asList(s.findings).length;
        const gapCount = asList(asObj(s.evidence)?.gaps ?? s.gaps).length;
        const cost = formatUsd(asObj(asObj(s.evidence)?.costs ?? s.costs)?.totalUsd);
        lines.push(`| \`${cell(s.id ?? "unknown")}\` | ${cell(exec)} | ${cell(acc)} | ${cell(judge)} | ${findingCount} | ${gapCount} | ${cost} |`);
      }
      lines.push("");
    }
    const skipped = asList(root.skippedScenarios).filter((v): v is string => typeof v === "string");
    if (skipped.length) {
      lines.push(`Skipped scenarios: ${skipped.map(s => `\`${s}\``).join(", ")}`, "");
    }
    for (const raw of root.scenarios) {
      const s = asObj(raw);
      if (s) lines.push(...renderScenarioSection(s, 2));
    }
    lines.push("Full raw evidence, transcripts, events, and citations are in `summary.json`.", "");
    return lines.join("\n");
  }

  const lines = renderScenarioSection(root, 1);
  lines.push("Full raw evidence, transcripts, events, and citations are in `summary.json`.", "");
  return lines.join("\n");
}

// The complete result is retained in summary.json; report.md renders a concise,
// redacted Markdown summary without duplicating raw transcripts or events.
export async function writeReport(output: string, result: unknown, secrets: readonly string[]): Promise<void> {
  const redactor = new Redactor(secrets);
  const sanitized = redactor.value(result);
  const json = JSON.stringify(sanitized, null, 2);
  if (json === undefined) throw new Error("Report result is not JSON serializable");
  await atomicWrite(join(output, "summary.json"), json + "\n", 0o600);
  await atomicWrite(join(output, "report.md"), renderMarkdownReport(sanitized), 0o600);
}
