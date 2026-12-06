# Providers and Decisions client reference

Patches `0006-provider-allowlist-and-openrouter-endpoint.patch` and
`0009-named-openrouter-reasoning.patch` add provider-family policy enforcement,
custom OpenRouter endpoints, unified OpenRouter reasoning effort for named
profiles, and a provider-agnostic Decisions API client.

## Provider-family allowlist

Configure `[provider].allowed_providers` to restrict model selection, model
cycling, fallback, dispatch, persisted routes, picker visibility, and direct
memory-sidecar calls.

```toml
[provider]
allowed_providers = ["openrouter"]
default_provider = "openrouter"
default_model = "openrouter:openai/gpt-4.1"
```

Supported provider family identifiers:

| Family | Scope |
| --- | --- |
| `claude` | Anthropic Claude |
| `openai` | OpenAI |
| `copilot` | GitHub Copilot |
| `antigravity` | Official Antigravity ACP |
| `gemini` | Google Gemini |
| `cursor` | Cursor |
| `bedrock` | Amazon Bedrock |
| `openrouter` | Built-in OpenRouter provider at its configured endpoint |
| `openai-compatible` | Named OpenAI-compatible profiles |
| `grok-build` | Grok Build routes |

Policy rules:

- An empty or absent list permits normal provider families except `jcode` and
  `antigravity`.
- A non-empty list fails closed for any family not listed and for unknown
  provider identities.
- The `jcode` hosted family is always denied, even if explicitly listed in
  `allowed_providers`.
- The `antigravity` family requires explicit `"antigravity"` membership in
  `allowed_providers` for discovery, login, restore, and interactive use. Even
  when allowlisted, providers whose `owns_agent_loop()` is true, including
  Antigravity ACP, are rejected for planning-only coordinators, policy-bound
  workers, and extractors.
- The allowlist does not block credential discovery or background catalog
  refresh; it blocks disallowed families from model selection, fallback, and
  completion requests.
- Refreshing credentials updates auth and transport without turning configured
  startup defaults into a launch override.

## OpenRouter endpoint and usage accounting

The built-in `openrouter` provider defaults to `https://openrouter.ai/api/v1`.
Endpoint resolution order:

1. `JCODE_OPENROUTER_API_BASE` environment variable
2. `[provider].openrouter_api_base` configuration key
3. `https://openrouter.ai/api/v1`

```toml
[provider]
default_provider = "openrouter"
default_model = "openrouter:openai/gpt-4.1"
openrouter_api_base = "https://eu.openrouter.ai/api/v1"
```

Endpoint behavior:

- Keeps the `OPENROUTER_API_KEY` credential and `openrouter:` model prefix.
- Applies to chat requests, model catalog refreshes, and usage or credit
  lookups.
- Keeps model, endpoint, and pricing caches isolated per runtime endpoint so
  stale data from another endpoint is ignored until refreshed.
- Chat streams request SSE usage accounting with `usage.include = true` on
  both the built-in `openrouter` provider and named `type = "openrouter"`
  profiles.
- Only finite provider-reported USD costs are recorded; missing or invalid
  costs remain absent rather than estimated.

## Named OpenRouter profiles and reasoning effort

Patch `0009-named-openrouter-reasoning.patch` ensures named
`type = "openrouter"` profiles retain OpenRouter reasoning behavior across
routed models, including after a session fork:

- Accepts OpenRouter reasoning effort settings for prefixed and unprefixed
  routed models.
- Emits the unified OpenRouter `reasoning.effort` request field rather than
  provider-specific OpenAI or DeepSeek fields.
- Honors explicit profile-level or model-level reasoning disablement.
- Honors `model_catalog = false` when live `/models` probing should stay off.

## Provider-agnostic Decisions client

Patch `0006-provider-allowlist-and-openrouter-endpoint.patch` provides a
Decisions API client configured under `[decisions]` and used by worker
delegation gates in patch `0008-worker-blueprints-and-policy-driven-dispatch.patch`.

| Key | Default | Description |
| --- | --- | --- |
| `[decisions].provider` | `auto` | Route selector: `auto`, `openrouter`, `typesafe`, `laya`, `aimlapi`, or a configured named OpenRouter profile. Subject to `allowed_providers`. |
| `[decisions].timeout_ms` | `10000` | Request timeout in milliseconds. |
| `[decisions].default_model` | None | Default decision model identifier. |
| `[[decisions.length_ranges]]` | Empty | Optional token-length tiers with `max_input_tokens` and `model` to route long prompts to a larger decision model. |

For OpenRouter-style endpoints, the client derives `{api_root}/alpha/decisions`
from the resolved API base URL, defaulting to
`https://openrouter.ai/api/alpha/decisions`. Responses record finite
provider-reported USD cost when present and never fabricate cost estimates.
For gate-specific tables `blocker_classification`, `report_gate`, and
`tier_routing`, see [Worker delegation reference](worker-delegation.md).
