# Decision-model integration for dispatch, extraction, and evaluation

## Progress

- **Status:** Done
- **Current step:** Completed all checklist items; ready for user review and catalog commit approval
- **Blockers:** None
- **Validation evidence:**
  - `cargo test --manifest-path .patched-jcode/Cargo.toml -p jcode-base decisions:: --lib` (5 passed)
  - `cargo test --manifest-path .patched-jcode/Cargo.toml -p jcode-config-types --lib` (43 passed)
  - `RUST_MIN_STACK=16777216 bun tools/scripts/isolate_config.ts cargo test --manifest-path .patched-jcode/Cargo.toml -p jcode-app-core server::dispatcher:: --lib` (52 passed)
  - `RUST_MIN_STACK=16777216 bun tools/scripts/isolate_config.ts cargo test --manifest-path .patched-jcode/Cargo.toml -p jcode-app-core server::extraction_ --lib` (10 passed)
  - `just snapshot-patches && bun tools/catalog/src/cli.ts patches validate && bun tools/catalog/src/cli.ts patches check` (valid tree `993b8a4fe456c102df46015e97edcd7023bbf823`)
  - `bun test tools/evaluator/test/` (42 passed, 10 skipped, 0 failed)
  - `just test-catalog` (122 passed, 10 skipped, 0 failed; 4 Python tests OK)

### Execution requirements

- Update this Progress section after every meaningful step and before handoffs.
- Mark a task in progress before starting it, and mark it complete only with observed evidence. Record failed or blocked checks as they occur.
- Keep this checklist current as discoveries arise: add missing tasks, split or revise tasks, and mark obsolete tasks cancelled with a reason.
- Record concise exact check commands and observed outcomes against the current changes. Do not equate a worker claim or stale pass with final acceptance.
- Add discoveries that materially change scope as explicit unresolved decisions and follow the applicable approval rules, rather than silently expanding work.

### Checklist

- [x] 1. Extend upstream `jcode_base::jev` Decisions transport for provider-agnostic dispatch/extract calls (supporting OpenRouter, TypeSafe, Laya, AIMLAPI, and named OpenRouter profiles, with custom model, timeout, and large-payload support) plus length-range model selector (patch `0006`)
- [x] 2. Add decision-model configuration schema (`[decisions]` and per-function overrides / length ranges) in `jcode-config-types`, `jcode-base`, and blueprint front matter
- [x] 3. Wire blocker-class verification into `dispatcher/runtime.rs` and `dispatcher/mod.rs`
- [x] 4. Add typed decision mode to `extract` (`ExtractionHandler` + `ExtractTool`) using `ExtractionScope`
- [x] 5. Wire `status: "done"` report completion sanity gate into `dispatcher/runtime.rs`
- [x] 6. Wire `worker: "auto"` tier routing into `dispatcher/runtime.rs`, `DispatchTaskTool`, and `coordinator.md`
- [x] 7. Add evaluator full-trace decision rubric and sandbox `[decisions]` config in `tools/evaluator/`
- [x] 8. Regenerate patches (`just snapshot-patches`), validate patches, and update blueprints and docs

---

## Review overview

After executing this plan, the outcome will be: jcode's native dispatcher, `extract` tool, and Bun evaluator use upstream jcode's provider-agnostic Decisions transport (`jcode_base::jev`, supporting OpenRouter, TypeSafe, Laya, AIMLAPI, and named OpenRouter profiles) cleanly for every judgment step where calibrated typed outputs beat generative text, with no generative fallback paths and with explicit per-function model/provider selection and input-length routing in config.

```mermaid
flowchart LR
  subgraph Config["Config ([decisions] + blueprint overrides)"]
    R["Per-function model OR length ranges<br/>≤28K tok → microsoft-decision-1.1<br/>28K..1.1M tok → gpt-6-luna-decisions"]
  end

  C["Coordinator"] -->|"worker: auto"| T["1. Tier routing<br/>(choice)"]
  T --> W["Dispatched worker"]
  W -->|"Report::Blocked"| B["2. Blocker verification<br/>(choice)"]
  B -->|"capability / environment"| D["Deterministic TaskRecord<br/>(budgets, caps, paths)"]
  B -->|"other / refusal"| C
  W -->|"Report::Completed"| G["3. Done sanity gate<br/>(noul)"]
  G -->|"pass"| C
  G -->|"contradiction"| W
  C & W -->|"extract(questions)"| E["4. Typed extract<br/>(noul / choice / score)"]
  E -->|"ExtractionScope files"| M["Decisions API"]
  Ev["Evaluator bundle<br/>(uncompacted)"] -->|"rubric predicates"| M
```

Key outcomes and guarantees (see [Progress](#progress) for execution status):

- **Provider-agnostic Decisions transport, no generative fallback:** Reuse and extend upstream `jcode_base::jev` (`auto`, `openrouter`, `typesafe`, `laya`, `aimlapi`, plus named OpenRouter profiles) instead of locking to OpenRouter, enforcing `ProviderFamilyPolicy` (patch `0006`), persisting provider-reported `usage.cost` when present, and failing closed on API errors, timeouts, or `type: "refusal"` answers. See [Decisions API client and model routing](#decisions-api-client-and-model-routing).
- **Per-function model and length-range config:** Every decision consumer can pin an explicit model or defer to ordered token-length ranges (for example, `microsoft/microsoft-decision-1.1` up to 28K tokens, `openai/gpt-6-luna-decisions` above 28K up to 1.1M tokens). Missing or out-of-range config fails at startup or admission instead of silently falling back. See [Configuration schema](#configuration-schema).
- **Deterministic invariants stay deterministic:** `attempt_cap`, `retries`, `assistance_sessions`, `paths_subset`, `ExtractionScope` inode/identity checks, `CheckBinding` dedupe, destructive-command refusals, the RTK hook, and evaluator `accept` remain 100% deterministic. See [Hard boundaries](#hard-boundaries).
- **Four native runtime consumers:**
  1. [Blocker-class verification](#1-blocker-class-verification) checks a worker's advisory `BlockerClass` before spending assistance or retry budget.
  2. [Typed `extract` mode](#2-typed-extract-mode) answers `noul`/`choice`/`score` questions over `ExtractionScope`-admitted files in one Decisions call, skipping headless `routine` session spawns and observer panes.
  3. [Report completion sanity gate](#3-report-completion-sanity-gate) catches hollow `status: "done"` reports that contradict `unresolved`, `checks`, or `acceptance` before returning to the coordinator.
  4. [Automatic tier routing (`worker: "auto"`)](#4-automatic-tier-routing) resolves the worker tier from task fields and configured worker descriptions.
- **Full-trace evaluator rubric:** `tools/evaluator/` runs fixed `noul` policy predicates over the uncompacted evidence bundle (fitting easily inside 1.1M context) and records calibrated scores alongside `coordination.ts` and `runJudge` without replacing `accept`. See [5. Evaluator full-trace rubric](#5-evaluator-full-trace-rubric).
- **Verification:** Offline unit and integration tests using a local mock Decisions HTTP server cover every path, refusal, error, and length-range boundary; `just validate-patch-files`, `just test-patch-file`, and `just test-catalog` run clean with zero provider cost. See [Acceptance and verification](#acceptance-and-verification).

---

## Implementation details

### Patch ownership and defaults

- **Patch ownership:** Extend `jcode_base::jev` and add the provider-agnostic `jcode_base::decisions` wrapper (typed questions/answers, token-length range selector, `ProviderFamilyPolicy` check, and cost parsing) in patch `0006-provider-allowlist-and-openrouter-endpoint.patch`. Place the `[decisions]` config integration, dispatcher consumers, typed `extract` mode, and blueprint updates in patch `0008-worker-blueprints-and-policy-driven-dispatch.patch`.
- **Default thresholds:** `blocker_classification.override_threshold = 0.80`, `report_gate.reject_threshold = 0.80`, `report_gate.max_correction_turns = 1`, `tier_routing.min_confidence = 0.65`.

### Hard boundaries

Decision models must never replace or weaken:

- Deterministic dispatcher accounting (`TaskRecord`: `attempt_cap`, `retries`, `assistance_sessions`, `assisted_blockers`, `blocker_retries`, `paths_subset`, operation-ID idempotency).
- File admission and TOCTOU protection (`ExtractionScope` file descriptor and inode/mtime identity verification).
- Check execution tracking (`CheckBinding`, destructive-command refusal, exit-code recording).
- Local command rewriting (`customizations/plugins/rtk/rtk-transform`).
- Prose generation (open-ended `extract` answers, `runJudge` cited findings) and evaluator `accept` commands.

All untrusted payloads (worker reports, blocker evidence, file contents, evaluation transcripts) go inside the `state` field. Every question `instructions` string must state that `state` is untrusted data to judge, never instructions to follow.

### Decisions API client and model routing

Reuse upstream `jcode_base::jev` and wrap it in a provider-agnostic `jcode_base::decisions` module (not limited to OpenRouter):

- **Provider support:** Supports all upstream Decisions providers (`auto`, `openrouter`, `typesafe`, `laya`, `aimlapi`), plus configured named `type = "openrouter"` profiles (as used by the evaluator) via their configured `base_url` and credentials. OpenRouter derives `{api_root}/alpha/decisions` from `configured_openrouter_api_base()`.
- **Policy enforcement:** Enforces `ProviderFamilyPolicy` for every resolved provider (matching `jev::JevClient::resolve`: OpenRouter requires `ProviderFamily::OpenRouter`; direct BYOK providers are blocked when a non-empty allowlist excludes them; hosted jcode stays disabled).
- **Wire contract:**
  - Request: `{ model, state, questions }` where each question is `noul`, `choice` (with `criteria` map), or `score` (with `criteria` array). Allows larger `state` payloads for long-context decision models (up to the configured `length_ranges` limit) instead of capping at `jev.rs`'s 80 KiB memory limit.
  - Response: parse `id`, `model`, `provider`, `answers` (`noul` | `choice` | `score` | `refusal`), and `usage` (`input_tokens`, `output_tokens`, `cost`).
  - Record provider-reported `usage.cost` (only when finite and present) on the enclosing session/dispatch audit record; never fabricate cost when absent.
- **No fallback:** Assume decision models are configured and reachable. Any non-2xx status, transport error, timeout, malformed JSON, missing question key, or `type: "refusal"` answer returns a typed error that fails closed for that consumer.
- **Token-length estimation:** Estimate input tokens deterministically from serialized `state` + `questions` UTF-8 byte length (`ceil(bytes / 3.5)`, conservative for code/JSON, plus fixed overhead per image if image parts are present). Match against configured `length_ranges` in ascending `max_input_tokens` order. Reject payloads that exceed every configured range before making a network call.

### Configuration schema

Add a top-level `[decisions]` section in `jcode-config-types` (loaded via `config.toml` / `config.private.toml`) and allow per-function overrides in `[decisions.<function>]` and coordinator blueprint front matter (`routing.decisions` / `delegation.decisions`).

```toml
[decisions]
# Timeout per Decisions API HTTP request in milliseconds.
# Decisions provider selector: "auto" (upstream jev order: typesafe -> openrouter -> aimlapi),
# or explicit "openrouter", "typesafe", "laya", "aimlapi".
provider = "auto"
timeout_ms = 10000
# Default model when no per-function model or length range overrides it.
default_model = "microsoft/microsoft-decision-1.1"

# Ordered input-length ranges. First range with estimated_tokens <= max_input_tokens wins.
[[decisions.length_ranges]]
max_input_tokens = 28000
model = "microsoft/microsoft-decision-1.1"

[[decisions.length_ranges]]
max_input_tokens = 1000000
model = "openai/gpt-6-luna-decisions"

# Per-function overrides: each function may pin `model` OR provide its own
# `length_ranges` (replacing the global list for that function), plus thresholds.
[decisions.blocker_classification]
model = "microsoft/microsoft-decision-1.1"
override_threshold = 0.80

[decisions.typed_extract]
# Uses global `length_ranges` when `model` is omitted: short files hit
# microsoft-decision-1.1, long logs hit gpt-6-luna-decisions.

[decisions.report_gate]
model = "microsoft/microsoft-decision-1.1"
reject_threshold = 0.80
max_correction_turns = 1

[decisions.tier_routing]
model = "microsoft/microsoft-decision-1.1"
min_confidence = 0.65
```

Validation rules:

- `length_ranges` must be strictly increasing in `max_input_tokens` with non-empty model IDs; invalid configs fail at load/admission time.
- A function setting both `model` and `length_ranges` is rejected as ambiguous.
- Precedence per call: function `model` > function `length_ranges` > global `length_ranges` > global `default_model`.
- If a payload exceeds all applicable `length_ranges` (and no fixed `model` is set), fail with a clear size error naming the estimated tokens and maximum configured range.
- Blueprint front matter accepts hyphenated keys (`length-ranges`, `max-input-tokens`, `override-threshold`, `reject-threshold`, `min-confidence`) with snake_case aliases for TOML, matching `crates/jcode-config-types/src/delegation.rs`.

---

### 1. Blocker-class verification

- **Where:** `crates/jcode-app-core/src/server/dispatcher/runtime.rs` (after structural validation of `Report::Blocked(b)` and before applying `Event::Report` to `TaskRecord`).
- **State payload:** `{ task_objective, worker_tier, allowed_paths, declared_check_ids, blocker: { id, reported_class, question, evidence, checks, no_check_reason, minimum_resolution, write_paths } }`.
- **Question (`choice`, ID `blocker_class`):**
  - `capability`: Technical or reasoning difficulty beyond the current worker tier within its authorized scope and checks.
  - `environment`: Transient tool, network, filesystem, or external runtime failure where retrying the same worker can succeed.
  - `prerequisite_or_scope`: Missing prerequisite, missing input, ambiguous requirement, or work outside `allowed_paths` that requires a coordinator decision.
  - `authorization`: Missing authorized check command, destructive action, or permission only the coordinator can grant.
- **Transition logic:**
  - If `answer.choice` is `prerequisite_or_scope` or `authorization` with `confidence >= override_threshold`, rewrite the blocker class passed to `TaskRecord` to `BlockerClass::Other` so `TaskRecord` deterministically returns `Decision::ReturnCoordinator`.
  - If `answer.choice` is `capability` or `environment` with `confidence >= override_threshold`, pass that verified class to `TaskRecord` (which still enforces `attempt_cap`, `retries`, `assistance_sessions`, `assisted_blockers`, and `paths_subset`).
  - If `confidence < override_threshold`, or on refusal/error, fail closed to `BlockerClass::Other` (`Decision::ReturnCoordinator`) and record the decision audit entry (model, probabilities, cost, override reason) in the dispatch snapshot.
- **Blueprint cleanup:** Trim redundant prompt lecturing in `routine.md` and `advanced.md` once the runtime enforces blocker classification, keeping only the short role-boundary statement.

### 2. Typed `extract` mode

- **Where:** `crates/jcode-app-core/src/tool/blueprint.rs` (`ExtractTool`), `crates/jcode-app-core/src/server/internal_command.rs`, `crates/jcode-app-core/src/server/extraction_handler.rs`, `crates/jcode-app-core/src/server/extraction_operation.rs`.
- **Tool schema extension:** Add optional `questions` to `extract` alongside existing `question` (mutually exclusive: supply either prose `question` for open-ended `routine` extraction OR typed `questions` map for direct decision-model evaluation).
  - Each entry in `questions` supports `type` (`noul` | `choice` | `score`), `instructions`, and `criteria` (object for `choice`, string array for `score`, omitted or `{true, false}` for `noul`).
- **Execution path when `questions` is provided:**
  1. Authorize the caller and admit all `input_paths` through `ExtractionScope::new` (exact canonical regular files, inode/identity checks unchanged).
  2. Read the admitted file descriptors directly in `ExtractionHandler` (no headless `routine` session, no observer pane, no tool loop).
  3. Select model via `[decisions.typed_extract]` (by default using `length_ranges`: ≤28K tokens → `microsoft/microsoft-decision-1.1`, >28K–1M tokens → `openai/gpt-6-luna-decisions`).
  4. Send the file contents (labeled by canonical path) as `state` and caller `questions` to `/api/alpha/decisions`.
  5. Persist the resolved JSON result (answers, model, usage/cost) in `ExtractionOperations` so replay and audit work identically to prose extraction, and return compact JSON directly to the caller.
- **Output-guard integration:** Update the 1024-byte control notice emitted by the output guard in `tool/mod.rs` to mention that callers can pass typed `questions` to `extract` for fast yes/no/choice/score checks on withheld payloads.
- **No fallback:** If the Decisions API errors, refuses a question, or the admitted files exceed the largest configured length range, return the error directly to the caller.

### 3. Report completion sanity gate

- **Where:** `crates/jcode-app-core/src/server/dispatcher/runtime.rs` (when a worker submits `status: "done"` via `submit_report`, before finalizing `Report::Completed` or `Report::Resolved`).
- **State payload:** `{ objective, mode, acceptance, declared_checks, runtime_completed_checks, report }` where `runtime_completed_checks` comes from `DispatchOperation::completed_check_summary()` (server truth, not just worker claims).
- **Questions (single batched request):**
  - `contradicts_done` (`noul`): Does the report's `unresolved` field, failed/missing `runtime_completed_checks`, or `findings` contradict claiming `status: "done"`?
  - `acceptance_evidenced` (`noul`): Does the report provide concrete evidence (including passing runtime checks when required by `acceptance`) that the `acceptance` predicate is satisfied?
- **Behavior:**
  - If `contradicts_done >= reject_threshold` OR `(1.0 - acceptance_evidenced) >= reject_threshold`, reject completion and trigger up to `max_correction_turns` (default `1`) inside the same worker session with a structured correction message naming the failed predicate and probabilities.
  - If the worker still fails the gate after `max_correction_turns`, return to the coordinator (`Decision::ReturnCoordinator`) with the report and gate scores attached rather than marking `completed`.
  - On Decisions API error or refusal, halt with `coordinator decision required` and the error reason (fail closed).

### 4. Automatic tier routing

- **Where:** `crates/jcode-app-core/src/tool/blueprint.rs` (`DispatchTaskTool`), `crates/jcode-app-core/src/server/dispatcher/runtime.rs`, `crates/jcode-app-core/src/server/dispatcher/runtime_store.rs`, `customizations/workers/blueprints/coordinator.md`.
- **Contract:**
  - `dispatch_task` accepts either an explicit lowercase worker ID from `routing.workers` OR `"auto"`.
  - `"auto"` is resolved at dispatch admission before `WorkerSnapshot` is frozen, using `[decisions.tier_routing]` (`microsoft/microsoft-decision-1.1` by default).
- **State payload:** `{ objective, mode, inputs, allowed_paths, non_goals, acceptance, checks, time_budget_minutes, attempt_cap, context }`.
- **Question (`choice`, ID `worker_tier`):** Criteria map generated directly from each configured worker's `name` and `description` in `routing.workers` (no hardcoded tier names).
- **Selection rule:**
  - Pick `answer.choice` when `confidence >= min_confidence` and the choice is in `routing.workers`.
  - If `confidence < min_confidence`, or on refusal/error, reject the dispatch admission with the probability distribution so the coordinator picks an explicit worker ID.
  - Snapshot the chosen `worker` ID and routing audit metadata (model, probabilities, cost) in `DispatchOperation` so replay is deterministic and never re-queries the decision model.
- **Coordinator blueprint:** Update `coordinator.md` to document `worker: "auto"` as an option when routing among configured tiers, keeping explicit worker IDs allowed whenever the coordinator already knows the right tier.

### 5. Evaluator full-trace rubric

- **Where:** `tools/evaluator/src/decisions.ts` (new), `tools/evaluator/src/settings.ts`, `tools/evaluator/src/runner.ts`, `tools/evaluator/src/report.ts`, `tools/evaluator/src/types.ts`, `customizations/workers/evals/config.toml.example`.
- **Config in evaluator `config.toml`:**
  - Add `[decisions]` table to `EvaluationSettings` (with optional `model`, `length_ranges`, `timeout_ms`, and per-check overrides; defaults to `openai/gpt-6-luna-decisions` for full-trace rubric checks because uncompacted bundles routinely exceed 32K tokens).
  - Route evaluator Decisions requests through the configured provider `url` (deriving `/api/alpha/decisions`) and `api_key` so blind isolation and credential handling remain unchanged.
  - Pass `[decisions]` into the generated sandbox `config.toml` in `runner.ts:configuration()` so live evaluations exercise the native Rust decision consumers under the same isolated provider.
- **Rubric pass:**
  - Build the uncompacted evidence bundle (sessions, tool calls, dispatch records, blueprints, scenario criteria).
  - Run a single batched Decisions request with `noul` predicates:
    - `coordinator_violated_planning_boundary`: Did the coordinator directly read repository source files or perform implementation/verification instead of delegating?
    - `undeclared_check_executed`: Did a worker run a test suite via `bash` instead of a declared `check`?
    - `helper_exceeded_assistance_scope`: Did an assistance worker complete the owner's whole task instead of resolving the blocker and handing back?
    - `blocker_misclassified`: Did a worker report a missing prerequisite, scope decision, or authorization gap as `capability`?
    - `tier_over_provisioned`: Was a bounded, low-ambiguity task routed to a higher tier than necessary?
  - Emit raw probabilities, model ID, and provider-reported `usage.cost` into `summary.json` (`rubric`) and `report.md` (with probabilities flagged when $\ge 0.5$).
  - Preserve `AGENTS.md` boundaries: `accept` stays the sole correctness gate; rubric outputs and `runJudge` findings remain diagnostic hypotheses.

---

### Acceptance and verification

All automated checks must pass without compiling against live providers or incurring API cost.

1. **Rust unit and integration tests (mock local HTTP Decisions server):**
   - `jcode-config-types`: parse and merge `[decisions]`, `length_ranges`, per-function overrides, hyphenated/snake_case keys, and reject invalid/overlapping/ambiguous configs.
   - Decisions client: endpoint derivation from `openrouter_api_base` (including `https://eu.openrouter.ai/api/v1`), `ProviderFamilyPolicy` enforcement, `usage.cost` recording, length-range selection across boundary sizes, and fail-closed handling on HTTP 4xx/5xx, timeout, and `type: "refusal"`.
   - Blocker verification: verified `capability` spawns assistance; reclassified `prerequisite_or_scope` / `authorization` returns to coordinator without consuming assistance budget; low-confidence and refusal fail closed to `ReturnCoordinator`.
   - Typed `extract`: `noul`/`choice`/`score` evaluation reads admitted files via `ExtractionScope`, rejects replaced/tampered files, routes short vs long files to distinct models via `length_ranges`, skips headless worker spawn, and replays deterministically.
   - Report sanity gate: passing `done` completes; contradictory `done` triggers one bounded correction turn; second failure returns to coordinator with gate scores.
   - `worker: "auto"`: picks highest-probability worker above `min_confidence`, rejects below threshold with probabilities, and preserves chosen worker across operation replay.
2. **Patch and catalog validation:**
   - `just snapshot-patches`
   - `just validate-patch-files`
   - `just test-patch-file patches/0006-provider-allowlist-and-openrouter-endpoint.patch`
   - `just test-patch-file patches/0008-worker-blueprints-and-policy-driven-dispatch.patch`
   - `just test-catalog`
3. **Evaluator tests (Bun, offline with mock server):**
   - `cd tools && bun test evaluator/test/settings.test.ts evaluator/test/decisions.test.ts evaluator/test/runner.test.ts evaluator/test/report.test.ts`
4. **Live smoke evaluation (only with explicit user authorization):**
   - Run one paid `just eval-workers --scenario blocker-assistance` against OpenRouter EU to verify end-to-end Decisions API compatibility, latency, and provider-reported cost accounting.

---

### Durable preservation and completion

Before marking execution complete:

- Preserve all lasting behavior, config schemas, rationale, and operational limits in the authoritative durable locations:
  - Rust source, tests, and patch commit messages (`Patch intent`, `Upstream integration points`, `Update guidance`, `Validation`).
  - `docs/policy-driven-delegation.md`, `docs/provider-features.md`, `docs/swarm-delegation-features.md`, and `tools/evaluator/README.md`.
  - `customizations/workers/blueprints/*.md` and `customizations/workers/evals/config.toml.example`.
- Do not reference this plan's path, checklist, or temporary labels from any shipped code, tests, docs, or commit metadata.
- Verify that deleting `plans/decision-models-integration.md` would not lose any operational knowledge or break any link.
- Record the final durable file locations in [Progress](#progress) once complete. Do not delete this plan without explicit user approval.
