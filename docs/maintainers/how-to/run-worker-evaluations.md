# Run worker evaluations

This guide shows maintainers how to prepare the pinned SDK, configure private
evaluation settings, run paid worker evaluations on Linux or macOS, inspect the
resulting reports, and clean disposable artifacts.

For schema details, sandbox isolation mechanics, and fixture provenance, see the
[evaluator and fixtures reference](../reference/evaluator-and-fixtures.md). For
the full review procedure, follow `/evaluate-worker-blueprints` and
[AGENTS.md](../../../AGENTS.md).

## Prerequisites

- Run all commands from the repository root.
- Install tools workspace dependencies once with `cd tools && bun install`.
- On Linux: Node.js 22.12+, `bwrap` (Bubblewrap), `socat`, `rg` (ripgrep), and
  working user, PID, and network namespaces.
- On macOS (Apple silicon): Multipass installed and authenticated on the host.
- Provider credentials and a spending limit configured on your provider account.
  Turn limits and timeouts do not cap API charges.

Live evaluation runs can incur provider charges and require explicit user
approval. Do not run them as part of `just test-catalog`.

## 1. Sync the pinned TypeScript SDK

The evaluator materializes the jcode TypeScript SDK from the upstream Git tag
pinned in `VERSION.txt` into `.tools/sdk/typescript/`. It does not require
`.patched-jcode`. If the tag is not cached locally, bootstrap fetches it.

Prepare the SDK explicitly:

```sh
bun tools/scripts/isolate_config.ts -- bun tools/catalog/src/cli.ts sdk-sync
```

## 2. Create and validate private evaluation settings

Generate the private, gitignored `customizations/workers/evals/config.toml` from
the adjacent credential-free example. The command creates the file with mode
`600` and refuses to overwrite an existing file:

```sh
bun tools/scripts/isolate_config.ts -- bun tools/evaluator/src/cli.ts init-config \
  --config customizations/workers/evals/config.toml
```

Edit `customizations/workers/evals/config.toml` to fill in your provider URL,
model IDs, and API key. Keep the file owned by your user with mode `600` and do
not share or commit it.

Validate settings and scenarios offline without building binaries or calling a
provider:

```sh
bun tools/scripts/isolate_config.ts -- bun tools/evaluator/src/cli.ts validate-settings \
  --config customizations/workers/evals/config.toml \
  --scenarios customizations/workers/evals/scenarios
```

Pass `--scenario <id>` to validate a single scenario. Run
`bun tools/scripts/isolate_config.ts -- bun tools/evaluator/src/cli.ts --help`
to list all CLI options.

## 3. Run evaluations on Linux

From the catalog root, run all seven default scenarios or a single scenario by
ID:

```sh
just eval-workers                 # all seven default scenarios
just eval-workers <scenario-id>   # one scenario
```

The catalog validates settings, builds or reuses exact native binaries from
`VERSION.txt` plus the ordered patch stack under `.tools/worker-eval/`, holds
the build lock for the run, and passes build provenance to the evaluator.

To verify the isolated build step without making live provider calls, run
`bun tools/catalog/src/cli.ts workers build` twice and confirm the second run
reuses identical binaries.

## 4. Run evaluations on macOS with Multipass

Blind Bubblewrap isolation requires Linux. On Apple silicon macOS, run
evaluations inside a dedicated Ubuntu 26.04 ARM64 Multipass guest.

1. Create and prepare the guest once:

   ```sh
   just eval-multipass-setup jcode-eval
   ```

   Setup installs Bun at the guest user's `$HOME/.bun/bin/bun` and checks stock
   Bubblewrap without changing host or guest sandbox policy.

2. Build or reuse binaries inside the guest without sending credentials:

   ```sh
   just eval-multipass-build jcode-eval
   ```

   Build stages tracked working-tree inputs from the version pin, patches,
   catalog and evaluator sources, plugins, blueprints, and scenarios. Add any
   new required files to the Git index first so they are staged. Missing
   tracked inputs, symlinks, unmerged files, or credential-like paths fail
   staging.

3. Run paid evaluations inside the guest:

   ```sh
   just eval-multipass-workers jcode-eval                 # all scenarios
   just eval-multipass-workers jcode-eval <scenario-id>   # one scenario
   ```

Each live run copies `customizations/workers/evals/config.toml` to a private
per-run guest path and deletes that copy on exit. If cleanup fails, the command
prints the guest name and path for manual removal. Results are copied back to
the host results directory, and build diagnostics go under
`.tools/worker-eval/multipass/`.

## 5. Review evaluation results

Locate the run directory under `customizations/workers/evals/results/<run-id>/`.
Each run directory and each per-scenario subdirectory contains:

- `report.md`: concise summary of execution status, acceptance attempts, tokens
  and provider-reported costs, deterministic and judge findings with citations,
  optional decision rubric scores, and evidence gaps.
- `summary.json`: complete redacted JSON result, including conversation history,
  SDK and native evidence, hook traces, diffs, and build provenance.

Treat both files as sensitive even though the configured API key is redacted.
Check acceptance, execution, cost, findings, and evidence gaps independently.
Missing cost or evidence is unknown, not clean. Reproduce any judge finding from
its cited native turns before changing blueprints, plugins, or patches.

## 6. Clean disposable artifacts

Use `just clean` to remove disposable evaluation results, Multipass run staging,
build and provenance metadata, patch test workspaces, stale temporary
directories older than one hour, and stale Git worktree metadata:

```sh
just clean --dry-run                # preview removals without deleting
just clean                          # remove disposable host artifacts
just clean --guest jcode-eval       # also clean run-* and temp dirs in the guest
just clean --all                    # also remove Cargo target caches and eval worktree
```

Flags can be combined, for example `just clean --dry-run --all --guest jcode-eval`.
`just clean` acquires active build and test locks before deleting and refuses to
run if a build or evaluation is in progress. Cleaning a Multipass guest removes
per-run directories and temp files while preserving its build cache, then runs
`multipass purge`.

Run `just help` or `bun tools/catalog/src/cli.ts --help` to discover all
catalog maintenance commands.
