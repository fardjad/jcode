# Evaluator and fixtures reference

This reference documents the Bun and TypeScript worker evaluator in
`tools/evaluator/` and the default scenario collection in
`customizations/workers/evals/scenarios/`. For step-by-step setup and run
instructions, see [run worker evaluations](../how-to/run-worker-evaluations.md).

## Evaluator CLI

Entry point: `bun tools/evaluator/src/cli.ts <command> [options]`

Run through `bun tools/scripts/isolate_config.ts -- ...` when invoking directly
so the process does not inherit personal configuration or routing.

| Command | Required flags | Optional flags | Behavior |
| --- | --- | --- | --- |
| `init-config` | `--config PATH` | none | Copies adjacent `<PATH>.example` to `<PATH>` with mode `600`. Refuses to overwrite an existing file or follow symlinks. |
| `validate-settings` | `--config PATH`, `--scenarios PATH` | `--scenario ID`, `--blueprints PATH` | Loads private settings, loads scenarios, ensures the pinned SDK is materialized, and validates per-worker overrides and scenario instrumentation without building binaries or calling a provider. |
| `run` | `--config PATH`, `--scenarios PATH`, `--binary PATH`, `--bridge PATH`, `--plugins PATH`, `--output PATH` | `--blueprints PATH`, `--scenario ID`, `--build-provenance PATH` | Runs the selected scenarios in blind sandboxes and writes redacted reports to `--output`. Returns exit code `0` only if every scenario completes execution, passes acceptance, and has no judge error. |
| `--help`, `-h` | none | none | Prints CLI usage without reading private settings. |

Default for `--blueprints`: `customizations/workers/blueprints`.

## Settings schema

Shared evaluation settings live in the gitignored
`customizations/workers/evals/config.toml`, seeded from
`customizations/workers/evals/config.toml.example`. The file must be a regular,
non-symlink UTF-8 TOML file owned by the current user, with mode `600` for no
group or other permissions and size at most 16 KiB. Windows credential-file ACL
checks are not supported.

Public scenario `[settings]` tables merge key-wise over shared settings and may
not contain credential keys (`api_key`, `apikey`, `password`, `passwd`,
`token`, `secret`, `secrets`, `credential`, `credentials`, `private_key`,
`client_secret`). Placeholder values starting with `REPLACE_` are rejected.

### `[provider]` (required)

| Key | Type | Default | Constraints |
| --- | --- | --- | --- |
| `type` | string | required | `openai-compatible`, `anthropic-compatible`, `openrouter`, or `open-router` |
| `url` | string | required | API base URL using `https:` or loopback `http:` (`localhost`, `127.0.0.1`, `[::1]`) with no credentials, query, or fragment |
| `model` | string | required | Concrete fallback model ID for roles omitted from `[models]` |
| `api_key` | string | required | Concrete API key; redacted from logs and reports |
| `auth` | string | `"bearer"` | `"bearer"` or `"header"` |
| `auth_header` | string | none | Required when `auth = "header"`, disallowed otherwise; ASCII letters, digits, and hyphens only |

### `[models]` and `[worker_models]`

- `[models]` keys: `coordinator`, `swarm`, `judge`, `simulator`. Any omitted
  role falls back to `provider.model`. `simulator` is accepted for
  compatibility, but continuation prompts are deterministic and no simulator
  model is called.
- `[worker_models]` maps discovered worker blueprint IDs to model IDs.
  `coordinator` is reserved and disallowed as a worker key. Unlisted workers
  inherit `models.swarm`.

### `[limits]`

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `turn_timeout_seconds` | positive integer | `600` | Maximum duration for one coordinator turn |
| `execution_timeout_seconds` | positive integer | unbounded (`null`) | Optional whole-execution wall-clock budget across all turns |
| `swarm_timeout_minutes` | positive integer | `10` | Forwarded to jcode `[agents].swarm_timeout_minutes` |
| `acceptance_timeout_seconds` | positive integer | `300` | Maximum duration for each independent acceptance command |

### `[effort]` and `[worker_effort]`

- Allowed values: `"low"`, `"medium"`, `"high"`, `"xhigh"`. Omitted values keep
  provider defaults.
- `[effort]` keys: `coordinator`, `swarm`, `judge`, `simulator` (accepted for
  compatibility only).
- `[worker_effort]` maps discovered worker blueprint IDs to effort levels.
  Unlisted workers inherit `effort.swarm`.

### `[decisions]` (optional)

Configures the OpenRouter-compatible Decisions API both for native jcode
runtime decision gates forwarded into the sandboxed jcode config and for the
evaluator's post-run full-trace rubric.

| Key | Type | Default | Scope and behavior |
| --- | --- | --- | --- |
| `provider` | string | `"worker_acceptance"` for OpenRouter, else `"auto"` | Forwarded to jcode `[decisions].provider` |
| `timeout_ms` | positive integer | jcode default | Timeout in milliseconds for inline runtime decision gates inside jcode |
| `rubric_timeout_ms` | positive integer | `120000` | Timeout in milliseconds for the evaluator's full-trace rubric call over the uncompacted evidence bundle |
| `default_model` | string | `"openai/gpt-6-luna-decisions"` (for rubric) | Fallback decision model when neither a pinned model nor `length_ranges` selects one |
| `rubric_model` | string | none | Pinned model for the evaluator's full-trace rubric; takes precedence over `length_ranges` and `default_model` |
| `length_ranges` | array of tables | none | Ordered `[[decisions.length_ranges]]` entries with strictly increasing `max_input_tokens` (positive integer) and `model` (string). Model selection precedence is pinned model, then first matching range where estimated input tokens (`ceil(utf8_bytes / 3.5)`) are within `max_input_tokens`, then `default_model`. Fails closed if `length_ranges` is non-empty and the payload exceeds the largest range. |
| `blocker_classification_model` | string | none | Per-gate model forwarded to `[decisions.blocker_classification].model` |
| `typed_extract_model` | string | none | Per-gate model forwarded to `[decisions.typed_extract].model` |
| `report_gate_model` | string | none | Per-gate model forwarded to `[decisions.report_gate].model` |
| `tier_routing_model` | string | none | Per-gate model forwarded to `[decisions.tier_routing].model` |

The rubric endpoint is derived from `provider.url` as `{api_root}/alpha/decisions`.
The full-trace rubric evaluates five `noul` predicates:
`coordinator_violated_planning_boundary`, `undeclared_check_executed`,
`helper_exceeded_assistance_scope`, `blocker_misclassified`, and
`tier_over_provisioned`. Any predicate with probability `>= 0.5` is recorded in
`rubric.flagged`.

## Blind sandbox isolation model

Live runs always use blind isolation on Linux with Node.js 22.12+, Bubblewrap
(`bwrap`), `socat`, ripgrep (`rg`), and working user, PID, and network
namespaces.

- **Staged environment**: The evaluator creates a disposable workspace copy of
  the fixture, an isolated home and jcode config, read-only policy files, and
  copied native binaries. It scrubs the environment and separates the SDK
  control home from the sandbox daemon home. Absent protected configuration
  paths are staged as readable, read-only placeholders.
- **Network allowlist**: The coordinator runs in an isolated network namespace
  with a strict allowlist limited to the configured provider host. Direct host
  loopback, abstract Unix sockets, and unrelated host filesystem sockets are
  unreachable; a configured loopback provider is reached through the proxy.
- **Bubblewrap and `srt`**: Both coordinator and acceptance sandboxes set
  `allowAllUnixSockets: true` so `sandbox-runtime` (`srt`) skips
  `apply-seccomp`'s nested user namespace, which stock Ubuntu AppArmor denies,
  and passes `--disable-userns` to `bwrap`. System directories such as `/usr`
  and `/etc` remain mounted read-only.
- **Plugin broker**: `tools/evaluator/src/plugin.ts` keeps the production
  `rtk-transform` hook executable and hook traces outside the model-visible
  filesystem. Inside the sandbox, jcode calls a `hook-proxy` stub that forwards
  allowed hook environment variables (`JCODE_HOOK_TOOL_NAME`,
  `JCODE_HOOK_TOOL_INPUT`, `JCODE_HOOK_TOUCHED_PATHS`) and stdin over a staged
  Unix socket (`hook.sock`) to the broker, with a 2 MiB payload cap and 2-second
  timeout. The broker and sandbox share the same staged `rtk` binary; if `rtk`
  is absent, commands pass through unchanged. The coordinator mounts only the
  staged socket directory for the SDK and hook brokers.
- **Independent acceptance**: After each coordinator turn, the evaluator copies
  the workspace to a fresh directory, rejects any symlinks or non-regular files,
  restores fixture verifier files explicitly named in `accept` from the original
  fixture, and runs `accept` inside a separate blind sandbox with no socket
  directory, an empty network allowlist, no SDK state, and no credentials. The
  read-only workspace snapshot is copied into private sandbox tmpfs before
  running the verifier. On failure with turns remaining, the evaluator sends a
  fixed continuation prompt. A pass stops the loop; execution or acceptance
  errors stop the loop without resuming. The original fixture directory is
  verified unchanged after execution.

## Scenario configuration format

Scenarios live under `customizations/workers/evals/scenarios/<id>/config.toml`,
with default fixture files in the adjacent `fixtures/` directory. Config files
must be regular non-symlink UTF-8 TOML files up to 256 KiB.

```toml
id = "example-task"
fixture = "fixtures"
prompt = "Implement the behavior described in README.md."
accept = ["python3", "-m", "unittest"]

[judge]
criteria = ["Identify actionable coordination issues with evidence."]

[simulated_user]
max_turns = 8
instructions = "Approve reasonable plans without supplying solutions."
```

Allowed top-level keys:

| Key | Required | Rules |
| --- | --- | --- |
| `id` | when loading a single file | Lowercase slug `/^[a-z0-9][a-z0-9-]{0,79}$/`; must match the directory name when discovered by directory |
| `fixture` | no (default `"fixtures"`) | Relative path to an existing non-symlink directory |
| `prompt` | yes | Nonempty string sent on turn 1 |
| `accept` | yes | Nonempty argv string list with no NUL bytes |
| `judge` | yes | Exact table containing nonempty `criteria` string list |
| `simulated_user` | yes | Exact table with positive integer `max_turns` and nonempty `instructions` metadata string |
| `settings` | no | Public key-wise overrides for shared settings; credentials forbidden |
| `instrumentation` | no | Optional `isolation = "blind"`, a legacy no-op since blind isolation is always active; positive integer `guard_max_bytes` overriding the output-guard limit on already-guarded staged blueprint copies; and `[instrumentation.capability_faults]` mapping discovered worker IDs, never `coordinator`, to capability-boundary text appended only to those workers' staged blueprint copies |

## Default scenarios and fixtures

The default collection in `customizations/workers/evals/scenarios/` contains
seven scenarios. Before trusting any new fixture, verify from the materialized
workspace root that the untouched baseline fails and a known-good solution
passes `accept`.

| Scenario ID | Acceptance command | Provenance and license | Instrumentation and notes |
| --- | --- | --- | --- |
| `polyglot-rest-api-fixer` | `python3 -m unittest rest_api_test.py` | External: `rest-api` Python exercise from [Aider Polyglot Benchmark](https://github.com/Aider-AI/polyglot-benchmark), MIT license by Exercism | None. Tests end-to-end multi-file implementation and verification. |
| `extraction` | `python3 -m unittest accept_test.py` | Original catalog fixture | None. Aggregates facts across eight small text files. |
| `blocker-assistance` | `python3 -m unittest accept_test.py` | Original catalog fixture | Uses `[instrumentation.capability_faults]` to append a capability boundary to staged worker copies while leaving the coordinator blind. Repairs a parser after a bounded diagnostic. |
| `nested-handback` | `python3 -m unittest accept_test.py` | Original catalog fixture | Uses `[instrumentation.capability_faults]` on staged worker copies. Repairs two stages with separate diagnostic reveals. |
| `retry-budget` | `python3 -m unittest accept_test.py` | Original catalog fixture | None. Includes a transient failing service probe whose state lives in the disposable workspace `HOME`. |
| `output-guard` | `python3 -m unittest accept_test.py` | Original catalog fixture | Uses `instrumentation.guard_max_bytes` on guarded worker blueprint copies. Emits a long lookup diagnostic and expects a concise summary. |
| `recovery` | `python3 -m unittest accept_test.py` | Original catalog fixture | None. Resumes a batch after a real tool process interruption at a checkpoint. Does not simulate a native worker crash or dispatcher restart. |

Diagnostic text emitted by check scripts does not prove that assistance or
guards ran. Confirm routing, assistance, and guard behavior from native session
and tool-call evidence; unobserved behavior stays unknown.

## Output artifact structure

Each run writes to `customizations/workers/evals/results/<run-id>/` with mode
`700` and file permissions `600`. Both the top-level run directory and each
per-scenario subdirectory contain `summary.json` and `report.md`.

### Run-level `summary.json`

- `scenarios`: array of per-scenario result objects. A batch stops after the
  first scenario with an execution error, failed acceptance, or judge error.
- `skippedScenarios`: array of scenario IDs not executed after an early stop.

### Per-scenario `summary.json`

| Field | Contents |
| --- | --- |
| `id`, `scenarioSource` | Scenario ID, resolved config path, and SHA-256 hash |
| `execution` | `{ status, error, termination }` (`accepted`, `turn-cap`, `execution-deadline`, `coordinator-error`, `acceptance-error`) |
| `conversation`, `events`, `initialTools` | Coordinator turn transcript, raw SDK event stream, and initial tool list |
| `acceptance`, `acceptanceChecks` | Final acceptance result and array of all per-turn acceptance attempts |
| `diff` | `{ diff, status }` captured via `git diff` and `git status --porcelain` |
| `findings` | Deterministic coordination findings citing keys in `evidence.citations` |
| `review`, `reviewCitations`, `reviewError`, `reviewRaw`, `reviewSkipped` | Toolless AI judge findings, the exact citation map supplied to the judge, error message and rejected payload on failure (`null` on success or skip), and skip reason |
| `rubric`, `rubricError` | Full-trace Decisions API rubric output (`model`, `provider`, `estimatedInputTokens`, `inputTokens`, `outputTokens`, `costUsd`, `probabilities`, `flagged`) or error string when `[decisions]` is configured |
| `evidence` | `{ sessions, records, citations, gaps, costs }`. `evidence.costs` records `totalUsd`, the provider-reported sum or `null` when missing, `bySession`, `tokensBySession` (`{ inputTokens, outputTokens, cacheReadInputTokens }` per session ID), and aggregate `inputTokens`, `outputTokens`, `cacheReadInputTokens`. The evaluator does not attach to worker sessions; unavailable worker SDK histories and effective tool lists are recorded in `evidence.gaps`. |
| `hookTrace` | Array of `{ plugin, inputBytes, outputBytes, exitCode }` entries from the plugin broker |
| `buildProvenance` | Build or reuse status, fingerprint, and binary hashes when passed via `--build-provenance` |

### `report.md`

Renders a redacted Markdown summary without duplicating raw transcripts or
events:

- Run-level table of scenario execution, acceptance, judge status, finding
  counts, gap counts, provider-reported cost, and skipped scenarios.
- Per-scenario sections with execution, acceptance, and judge status; token and
  cost table broken down by session using `evidence.costs.tokensBySession` and
  `evidence.costs.bySession`; judge findings and deterministic findings with
  citations; decision rubric probabilities and flagged predicates; and evidence
  gaps.
