# Configure providers and workers

This guide shows how to configure local provider routing, OpenRouter options,
worker blueprint overrides, Decisions API gates, and the RTK hook in
`~/.jcode/config.private.toml`.

## Keep machine-specific settings in config.private.toml

Put local provider routes, model choices, and overrides in
`~/.jcode/config.private.toml` rather than editing `~/.jcode/config.toml`.
jcode merges `config.private.toml` over `config.toml` before applying defaults
and environment variables. See [Private configuration](../reference/private-config.md)
for full merge and precedence rules.

## Restrict allowed provider families

To prevent accidental fallback or model cycling to unintended providers, set
`[provider].allowed_providers` in `~/.jcode/config.private.toml`:

```toml
[provider]
allowed_providers = ["openrouter"]
default_provider = "openrouter"
default_model = "openrouter:openai/gpt-4.1"
```

When `allowed_providers` is non-empty, jcode allows only the listed families
and rejects unknown provider identities. The `jcode` hosted family is always
denied, and `antigravity` requires explicit listing. See
[Providers reference](../reference/providers.md) for the complete family list.

## Configure OpenRouter

### Point OpenRouter at the EU endpoint

Set `openrouter_api_base` under `[provider]` to route chat requests, model
catalog refreshes, and usage lookups through the EU deployment:

```toml
[provider]
default_provider = "openrouter"
default_model = "openrouter:openai/gpt-4.1"
openrouter_api_base = "https://eu.openrouter.ai/api/v1"
```

To override the endpoint for a single process without editing config, set
`JCODE_OPENROUTER_API_BASE` in the environment.

### Use a named OpenRouter profile with reasoning effort

Named `type = "openrouter"` profiles accept OpenRouter reasoning efforts across
routed models and send the unified `reasoning.effort` request field. You can
also disable live `/models` catalog probing with `model_catalog = false`:

```toml
[provider.profiles.or_eu]
type = "openrouter"
api_base = "https://eu.openrouter.ai/api/v1"
model_catalog = false
```

See [Providers reference](../reference/providers.md) for cache isolation,
usage reporting, and profile reasoning details.

## Override worker blueprint models and limits

Each shipped blueprint in `customizations/workers/blueprints/` defines a role
such as `coordinator`, `routine`, `advanced`, or `expert`. Override per-worker
model, reasoning effort, timeout, tool lists, or child delegation in
`~/.jcode/config.private.toml` under `[agents.worker_blueprints.<name>]`:

```toml
[features]
swarm = true

[agents]
swarm_model = "openrouter:openai/gpt-4.1"
swarm_effort = "medium"
swarm_timeout_minutes = 20

[agents.worker_blueprints.routine]
model = "openrouter:openai/gpt-4.1-mini"
effort = "low"
timeout_minutes = 15

[agents.worker_blueprints.advanced]
model = "openrouter:anthropic/claude-sonnet-4"
effort = "medium"
timeout_minutes = 25

[agents.worker_blueprints.expert]
model = "openrouter:anthropic/claude-opus-4"
effort = "high"
timeout_minutes = 30
```

You can also restrict tools per worker with `enabled = [...]` or
`disabled = [...]`, or restrict nested delegation with
`allowed_child_blueprints = [...]`. See
[Worker delegation reference](../reference/worker-delegation.md) for all
blueprint override fields.

## Configure the Decisions API client and gates

The coordinator can call a provider-agnostic Decisions API for automatic tier
routing, blocker classification, and worker report gating. Add a `[decisions]`
section to `~/.jcode/config.private.toml`:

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

Setting `provider` to `auto`, `openrouter`, `typesafe`, `laya`, `aimlapi`, or
a named OpenRouter profile resolves the route through the provider policy.

## Enable the RTK command transformer hook

The catalog template `customizations/config.toml` enables the RTK
`pre_tool_transform` hook by default. If you manage your own `config.toml` or
want to enable it in `~/.jcode/config.private.toml`, add:

```toml
[hooks]
pre_tool_transform = ["python3 ~/.jcode/plugins/rtk/rtk-transform"]
```

Ensure `python3` is Python 3.14 or newer and `rtk` is installed on your `PATH`.
See [Plugins reference](../reference/plugins.md) for how the adapter rewrites
`bash` commands and fails open.
