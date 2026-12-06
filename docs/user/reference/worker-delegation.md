# Worker delegation reference

Patch `0008-worker-blueprints-and-policy-driven-dispatch.patch` adds reusable
Markdown worker blueprints, coordinator routing policy, Decisions API gates,
read-only worker observer panes, bounded output guards, and structured
extraction.

## Architecture and dispatch flow

When `[features].swarm = true` and a coordinator blueprint or worker blueprint
is active, jcode replaces the upstream generic swarm tools with policy-driven
`dispatch_task`, `extract`, and `follow_up_session` tools.

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant D as Decisions API (optional)
    participant W as Worker (Routine / Advanced / Expert)
    participant H as Assistant Worker (next tier)

    C->>D: Select tier (when worker = "auto")
    D-->>C: Recommended tier + confidence
    C->>W: dispatch_task (objective, allowed_paths, checks, attempt_cap)
    W->>W: Execute within frozen policy and output guard
    alt Completed
        W-->>C: submit_report (status = completed)
        opt Report gate enabled
            C->>D: Validate report completeness
            D-->>C: Accept or request correction turn
        end
    else Blocked
        W-->>C: submit_report (status = blocked, blocker payload)
        opt Blocker classification enabled
            C->>D: Classify blocker (capability / environment / other)
        end
        alt Capability blocker (assist-next)
            C->>H: Scoped assistance dispatch
            H-->>W: Handback with preserved state
            W-->>C: Final submit_report
        else Environment blocker (retry)
            C->>W: Retry within budget
        else Other or budget exhausted
            W-->>C: Return blocker to coordinator
        end
    end
```

## Blueprint files and front matter

jcode loads Markdown blueprints from `~/.jcode/worker-blueprints/` by default,
or from `[agents].worker_blueprints_dir`. The catalog ships four blueprints in
`customizations/workers/blueprints/`: `coordinator.md`, `routine.md`,
`advanced.md`, and `expert.md`.

### Coordinator blueprint front matter

| Field | Description |
| --- | --- |
| `enabled-tools` | Explicit tool allowlist for the planning-only coordinator, such as `read`, `write`, `todo`, `skill_manage`, and `bg`. |
| `routing.workers` | Ordered list of worker IDs eligible for dispatch, such as `[routine, advanced, expert]`. |
| `routing.budget` | Operation limits: `retries` and `assistance-sessions`. |
| `routing.on-blocked` | Per-blocker-class policy map for `capability`, `environment`, and `default`, specifying `action` as `assist-next`, `retry`, or `return`, plus `worker`, `max-retries`, `on-unavailable`, and `on-exhausted`. |
| `delegation.output-guard` | Text output cap, such as `{max-bytes: 8192}`. |
| `delegation.extraction` | Blueprint ID used for bounded read-only `extract` calls, such as `routine`. |

### Worker blueprint front matter

| Field | Description |
| --- | --- |
| `name` | Lowercase worker identifier. |
| `description` | Role summary exposed to the coordinator. |
| `communication-policy` | Communication boundary, such as `report-to-parent`. |
| `delegation` | Optional `output-guard` and `extraction` settings for tiers that can run read-only extraction. |
| `input-schema` | Optional JSON Schema validating dispatch payloads: `task_id`, `blocker_id`, `source_session_id`, `objective`, `mode`, `inputs`, `allowed_paths`, `non_goals`, `acceptance`, `time_budget_minutes`, and `attempt_cap`. |
| `output-schema` | Optional JSON Schema validating `submit_report` payloads. |

## Configuration and blueprint overrides

Enable swarm delegation and set global defaults or per-blueprint overrides in
`~/.jcode/config.toml` or `~/.jcode/config.private.toml`:

```toml
[features]
swarm = true

[agents]
swarm_model = "provider:model-id"
swarm_effort = "medium"
swarm_timeout_minutes = 20
worker_blueprints_dir = "~/my-blueprints"

[agents.worker_blueprints.routine]
model = "provider:model-id"
effort = "low"
timeout_minutes = 15
enabled = ["read", "agentgrep"]
disabled = ["bash"]
allowed_child_blueprints = ["routine"]
```

Override rules:

- Omitted override keys inherit from the blueprint file, then `[agents]`
  defaults.
- `enabled = []` clears the override's enabled-tool restriction rather than
  disabling all tools.
- Providers whose `owns_agent_loop()` is true, including Antigravity ACP, are
  rejected for planning-only coordinators, policy-bound workers, and
  extractors.

## Decisions API routing and quality gates

When `[decisions]` is configured, the dispatcher can invoke the
provider-agnostic Decisions client from patch `0006` for three optional gates:

```toml
[decisions]
provider = "openrouter"
timeout_ms = 10000
default_model = "microsoft/microsoft-decision-1.1"

[[decisions.length_ranges]]
max_input_tokens = 28000
model = "microsoft/microsoft-decision-1.1"

[[decisions.length_ranges]]
max_input_tokens = 1000000
model = "openai/gpt-6-luna-decisions"

[decisions.blocker_classification]
model = "microsoft/microsoft-decision-1.1"
override_threshold = 0.80

[decisions.report_gate]
model = "microsoft/microsoft-decision-1.1"
reject_threshold = 0.80
max_correction_turns = 1

[decisions.tier_routing]
model = "microsoft/microsoft-decision-1.1"
min_confidence = 0.65
```

| Gate table | Default threshold or limit | Purpose |
| --- | --- | --- |
| `[decisions.tier_routing]` | `min_confidence = 0.65` | Selects a worker tier when the coordinator passes `worker = "auto"`. |
| `[decisions.blocker_classification]` | `override_threshold = 0.80` | Classifies worker blockers before applying `routing.on-blocked`. |
| `[decisions.report_gate]` | `reject_threshold = 0.80`, `max_correction_turns = 1` | Checks worker reports for completeness and requests bounded correction turns when rejected. |

## Declared checks, attempt caps, and assistance handback

- When a task is dispatched, jcode freezes the active worker, extractor, and
  communication policies for the duration of that operation.
- Authorized shell checks are declared in the dispatch request by ID with exact
  executable commands. Workers run only declared checks and report every run,
  exit code, and result in `submit_report`.
- Each dispatch carries an `attempt_cap` and respects `routing.budget` limits
  for retries and assistance sessions.
- When a capability blocker triggers `assist-next`, the next-tier worker
  receives a scoped assistance turn with `write_paths` restricted to a subset
  of the owner's `allowed_paths`, then hands remaining work back to the owning
  worker session with preserved state.

## Worker observer panes

Enable read-only live observer panes in the terminal UI to watch active
workers without interrupting their sessions:

```toml
[terminal]
dispatch_worker_panes = true
```

Observer stream caps protect terminal memory and rendering:

- Assistant text preview cap: 4096 characters via `MAX_OBSERVER_TEXT_CHARS`
- Tool output preview cap: 16384 characters via `MAX_OBSERVER_TOOL_OUTPUT_CHARS`

## Native output guard and extraction

- Tool results exceeding the blueprint's `delegation.output-guard.max-bytes`
  cap, 8192 bytes in the shipped blueprints, are withheld from inline context
  and spilled to a file under
  `<runtime_dir>/jcode-tool-payloads/<session_id>/`. Image attachments do not
  count against the text byte limit and are preserved alongside the withheld
  payload.
- Workers and coordinators can call `extract` on canonical file paths with
  either an open-ended factual `question` for a read-only extractor worker or
  typed `questions` of type `noul`, `choice`, or `score` evaluated through the
  Decisions API.
- Coordinators receive compact summaries capped at 2000 characters via
  `SUMMARY_MAX_CHARS`, keeping the final 400 characters visible, and can
  inspect omitted sections via `follow_up_session` with a default
  2000-character page limit.

## System prompt alignment and hooks

- Dispatched worker and extractor sessions load their blueprint instructions
  into `session.system_prompt` and append `AGENTS.md` for dispatched workers,
  without injecting upstream `DEFAULT_SYSTEM_PROMPT`, `MERMAID_PROMPT`, or
  `Available Skills`.
- Coordinator and normal interactive sessions retain the base system prompt.
- Upstream `pre_tool_transform` hooks continue to apply inside worker
  sessions; see [Plugins reference](plugins.md).
