# Get started

## Install

You need Git and Bun on PATH. The shipped RTK hook also requires Python 3.14
or newer, available as `python3` on PATH.

**macOS / Linux** (also requires `curl`, `tar`, and `sha256sum` or `shasum`):

```bash
git clone --branch personalized https://github.com/fardjad/jcode.git "$HOME/.jcode/source"
cd "$HOME/.jcode/source"
bash tools/scripts/install.sh
bun tools/scripts/setup_assets.ts
```

**Windows PowerShell:**

```powershell
git clone --branch personalized https://github.com/fardjad/jcode.git "$HOME\.jcode\source"
Set-Location "$HOME\.jcode\source"
& .\tools\scripts\install.ps1
bun tools/scripts/setup_assets.ts
```

Run each command only after the previous one succeeds. Follow the installer's
PATH instructions, then launch `jcode`.

Setup installs the files in [`customizations/`](../customizations/):

| Source | Installed destination |
| --- | --- |
| `customizations/config.toml` | `~/.jcode/config.toml` |
| `customizations/plugins/` | `~/.jcode/plugins/` |
| `customizations/skills/` | `~/.jcode/skills/` |
| `customizations/workers/blueprints/` | `~/.jcode/worker-blueprints/` |

Setup uses symlinks by default and falls back to copies if symlinks are
unavailable. Use `--copy` to force copies. Set `JCODE_HOME` to use a different
jcode home. Linked assets reflect the checkout, including local additions.
Copies include only allowlisted content: shipped plugins and skills need an
explicit `!/name/` entry in their source directory's `.gitignore`. Unlisted
local plugins and skills stay out of copies.

Passing `--copy` also converts links created by setup into copies. Later runs
do not recognize those copies as managed assets.

An existing unmanaged `config.toml`, including a symlink to your dotfiles, is
preserved and skipped with a notice. Merge the template settings yourself if
you keep that file. Setup never manages `config.private.toml` and does not
replace unmanaged asset directories. If it reports a conflict, back up and
move the conflicting destination yourself before retrying.

## Configure

The [shipped template](../customizations/config.toml) sets display, feature,
tool, hook, and compaction settings. Compaction starts at 80% of the model
window or a 250,000-token budget, whichever is smaller. At 95% of that budget,
jcode may drop older messages without summarizing them if compaction is not
ready. Set your provider, endpoint, models, and reasoning effort privately.

Keep personal settings in `~/.jcode/config.private.toml`, beside the logical
`config.toml` path, even when the main file is symlinked elsewhere. Private
settings override the main file, and environment overrides take precedence
over both. Tables merge recursively, while arrays and scalar values replace
the corresponding main-file value. Both files reload live. Setup neither
creates nor updates the private file.

Create the private file locally, outside version control. On macOS or Linux,
restrict its permissions with `chmod 600 ~/.jcode/config.private.toml`; on
Windows, restrict access using the file's security permissions.

The following example selects OpenRouter models and its EU endpoint. Model
availability, provider identifiers, prices, and supported reasoning levels can
change, so adapt it to your provider.
No credentials or private search endpoint are included.

```toml
[provider]
# The coordinator is planning-only: it handles planning and judgment and
# delegates all execution to workers. Give it a larger, more intelligent
# frontier model rather than optimizing only for cost.
default_provider = "openrouter"
default_model = "openrouter:openai/gpt-6.1-sol"
# Omit this setting to use the global OpenRouter endpoint.
openrouter_api_base = "https://eu.openrouter.ai/api/v1"
allowed_providers = ["openrouter"]
# OpenRouter reads this effort key and sends it as unified reasoning effort.
openai_reasoning_effort = "medium"
openai_service_tier = "flex"
same_provider_account_failover = false
retry_backoff_cap_secs = 300

[agents]
# Workers handle bounded tasks. A smaller, cheaper, faster model with higher
# reasoning effort can be a good fit. Check that the model supports the effort.
swarm_model = "openrouter:openai/gpt-6-luna"
swarm_root_effort = "medium"
swarm_effort = "xhigh"
memory_model = "openrouter:openai/gpt-6-luna"

# Per-blueprint overrides replace front-matter model and effort values.
# dispatch_task requires a concrete model for every worker in routing.workers
# (no swarm_model fallback).
[agents.worker_blueprints.routine]
model = "openrouter:openai/gpt-6-luna"
effort = "xhigh"

[agents.worker_blueprints.advanced]
model = "openrouter:openai/gpt-6.1-terra"
effort = "medium"

[agents.worker_blueprints.expert]
model = "openrouter:anthropic/claude-opus-5-5"
effort = "medium"

[ambient]
model = "openrouter:openai/gpt-6-luna"

[autoreview]
# Review is judgment-heavy, so this setup uses the larger model here too.
model = "openrouter:openai/gpt-6.1-sol"

[autojudge]
model = "openrouter:openai/gpt-6-luna"

[websearch]
engine = "searxng"
prefer_native = false
fallback_engines = []
# Set searxng_url locally, or use JCODE_SEARXNG_URL in your environment.
# This engine needs an endpoint before it can perform searches.

# Optional Decisions API routing and gates (blocker verification, typed
# extract, done-report sanity gate, and worker = "auto" tier selection).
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

- Sign in to your provider through jcode. Update `allowed_providers` and model
  overrides together when choosing another provider.
- Coordinator and worker model choices are a starting point, not a guarantee.
  Evaluate quality, latency, and cost on your own tasks.
- See [worker blueprints](../customizations/workers/README.md) for model setup.
- For hook details, see [plugins](../customizations/plugins/README.md). For
  provider choices, see [provider configuration](provider-features.md).

## Upgrade

Update the checkout, binary, and customizations together. A binary-only update
will not refresh the config template, plugins, blueprints, or skills.

**macOS / Linux:**

```bash
cd "$HOME/.jcode/source"
git pull --ff-only
bash tools/scripts/install.sh
bun tools/scripts/setup_assets.ts
```

**Windows PowerShell:**

```powershell
Set-Location "$HOME\.jcode\source"
git pull --ff-only
if ($LASTEXITCODE -ne 0) { throw "Checkout update failed" }
& .\tools\scripts\install.ps1
bun tools/scripts/setup_assets.ts
```

Stop if any step fails. Linked assets update with the checkout. Setup refuses
to overwrite existing copied asset directories, even copies made by an earlier
setup. To refresh them, back up and move those directories yourself, then run
setup again with `--copy` if you want copies. A copied `config.toml` is treated
as unmanaged and skipped; review and merge template changes yourself, or back
it up and move it before rerunning setup. Setup does not use a state ledger.

When using a linked config, put personal overrides in `config.private.toml`
instead of editing the shared template. Review upstream template changes on
upgrade, since a linked main config follows the checkout immediately.

Review release notes for new hook settings, then restart jcode. To select a
binary version, use `bash tools/scripts/install.sh vX.Y.Z` or
`& .\tools\scripts\install.ps1 -Version vX.Y.Z`. This does not pin the
checkout's assets.

## Cleanup and reset

Patch `0011-runtime-artifact-cleanup.patch` runs non-blocking TTL pruning on
jcode server startup: spilled output-guard payloads (24h, plus a 6h periodic
sweep), terminal dispatch/extraction ledgers (7d), closed `dispatch-*` /
`extract-*` worker transcripts (7d; user sessions are never touched), and
completed background task outputs (24h; the durable
`reload-pending-completions.json` reload handoff is never pruned).

- `just clean [--dry-run] [--all] [--guest GUEST]`: removes catalog evaluation
  results, temporary staging/test directories, and stale preserved worktrees
  (`--all` also clears Cargo target caches when no build lock is held).
- `just reset-jcode [--dry-run] [--yes] [--force]`: removes all local jcode
  runtime state while preserving repo-managed asset symlinks,
  `config.private.toml`, authentication/key files, and `~/.jcode/source`.
