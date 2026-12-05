# Artifact, reset, and runtime cleanup for jcode

## Progress

- **Status:** Done
- **Current step:** Implemented all checklist items, validated patch `0011` and catalog tests; ready for user review and catalog commit approval
- **Blockers:** None
- **Validation evidence:**
  - `RUST_MIN_STACK=16777216 bun tools/scripts/isolate_config.ts cargo test --manifest-path .patched-jcode/Cargo.toml -p jcode-app-core server::runtime_gc:: --lib` (5 passed, 0 failed)
  - `just snapshot-patches && just validate-patch-files && just check-patch-isolation` (valid tree `d37265b4a24a5e3c400d19b37e44ceeffe856281`, `ok 0011-runtime-artifact-cleanup.patch`)
  - `just test-catalog` (130 passed, 10 skipped, 0 failed; 4 Python tests OK)
### Execution requirements

- Update this Progress section after every meaningful step and before handoffs.
- Mark a task in progress before starting it, and mark it complete only with observed evidence. Record failed or blocked checks as they occur.
- Never run destructive cleanup or reset tests against the real `~/.jcode` or `~/.config/jcode`; test against disposable `HOME` and XDG directories via `tools/scripts/isolate_config.ts`.
- Do not rebase, reset, or rebuild a tree used by an active build, test, or evaluation.

### Checklist

- [x] 1. Add catalog build/eval cleanup command (`tools/catalog/src/clean.ts` + `cli.ts` + `just clean`)
- [x] 2. Auto-clean Multipass guest staging dirs (`run-<uuid>`) in `tools/catalog/src/multipass.ts` `finally` block
- [x] 3. Add full jcode state reset script (`tools/scripts/reset_jcode_state.ts` + `just reset-jcode`) with dry-run, safety guards, and preservation allowlist
- [x] 4. Add runtime TTL pruning as its own dedicated patch `0011-runtime-artifact-cleanup.patch` (depends on `0008`): tool payloads 24h, terminal dispatch/extraction ledgers 7d, closed `dispatch-*`/`extract-*` sessions 7d, upstream background tasks 24h
- [x] 5. Add focused unit/integration tests for `clean`, `multipass`, `reset_jcode_state`, and Rust runtime pruning (`server::runtime_gc::`)
- [x] 6. Snapshot patch `0011`, verify patch isolation (`just check-patch-isolation` + `just validate-patch-files`), run `just test-catalog`, and update `docs/`

## Review overview

This plan closes the disk-accumulation gaps across three layers:

1. **Catalog build, test, and eval artifacts (`just clean`)**: removes Cargo target caches, `.patched-jcode/target`, old eval results, Multipass diagnostics/guest runs, and stale preserved worktrees on demand.
2. **Full jcode local-state reset (`just reset-jcode`)**: wipes everything jcode writes under `~/.jcode/`, `<runtime_dir>/`, and `<task_dir>/` while preserving only symlinked repo assets, `config.private.toml`, authentication/key files, and the catalog checkout (`~/.jcode/source`).
3. **Automatic runtime pruning (new patch `0011-runtime-artifact-cleanup.patch` + `multipass.ts`)**: bounds long-lived disk growth for output-guard payloads, dispatch/extraction operation ledgers, ephemeral worker/extractor transcripts, upstream background task outputs, and Multipass VM run directories.

## Decisions locked in

| Area | Chosen policy |
| --- | --- |
| Output-guard spilled payloads (`<runtime_dir>/jcode-tool-payloads/<session_id>/`) | 24h TTL sweep on server startup + periodic sweep (safe for parent follow-up `extract` calls) |
| Dispatch & extraction operation ledgers (`~/.jcode/dispatch-operations/`, `extraction-operations/`) | Auto-prune terminal records (plus matching `.lock`/`.bak`) older than 7 days on server startup |
| Ephemeral worker/extractor transcripts (`~/.jcode/sessions/dispatch-*`, `extract-*`) | Auto-prune closed `dispatch-*` and `extract-*` sessions older than 7 days on server startup; never touch user sessions |
| Upstream background task files (`<task_dir>/*.output`, `*.status.json`) | Auto-call `BackgroundTaskManager::cleanup(24)` on server startup; other upstream junk (`reload-traces/`, `reload-recovery/`, `profiles/heap/`, caches) cleaned by `just reset-jcode` |
| Multipass VM staging directories (guest `/home/ubuntu/.local/share/jcode-multipass/run-*`) | Auto-remove `$run` in `multipass.ts` `finally` block after results retrieval (preserve `build-cache/`) |

---

## 1. Catalog build and eval cleanup (`just clean`)

### Implementation

- Add `tools/catalog/src/clean.ts`, wire `clean [--dry-run] [--all] [--guest <name>]` into `tools/catalog/src/cli.ts`, and expose `just clean *args` in `justfile`.
- Default (`just clean`):
  - Removes `customizations/workers/evals/results/worker-eval-*`
  - Removes `.tools/worker-eval/multipass/run-*`, `.tools/worker-eval/builds/*`, `.tools/worker-eval/provenance/*`
  - Removes `.tools/patch-tests/*`
  - Removes stale host temp dirs matching `/var/tmp/jcode-eval-*`, `/var/tmp/jcode-accept-*`, `/tmp/jcode-sdk-*`, `/tmp/jc-*`, `/tmp/jcode-multipass-*`, `/tmp/jcode-patches-*` (only those owned by the current UID and older than 1 hour, or all when no active lock is held)
  - Prunes `.git/patch-worktrees/preserved-*` and runs `git worktree prune`
  - If `--guest <name>` is passed, cleans `/home/ubuntu/.local/share/jcode-multipass/run-*` and `/var/tmp/jcode-eval-*` / `/tmp/jcode-sdk-*` / `/tmp/jc-*` inside that Multipass guest (preserving `build-cache/`) and runs `multipass purge`
- Heavy caches (`--all`):
  - Also removes `.tools/cargo-target/`, `.patched-jcode/target/`, and `.tools/worker-eval/worktree` (checks `build.lock` / `catalog.lock` first and refuses if an active build or eval holds the lock).
- `--dry-run`: prints every path and byte size that would be removed without deleting anything.

### Safety invariants

- Acquire or non-blockingly probe `.tools/worker-eval/build.lock` and `.tools/cargo-target/patch-validation/catalog.lock` before deleting caches so `just clean` never tears down a running build or eval.
- Never delete tracked files, `customizations/workers/evals/config.toml`, `.tools/nextest/exclusions/`, or `.patched-jcode` source itself (only `.patched-jcode/target` under `--all`).

---

## 2. Multipass auto-cleanup (`tools/catalog/src/multipass.ts`)

### Implementation

- In `tools/catalog/src/multipass.ts`, inside the `finally` block immediately after results retrieval (lines 225–244), add a guest cleanup step:
  ```sh
  rm -rf -- "$1"
  ```
  where `$1` is `${run}` (`/home/ubuntu/.local/share/jcode-multipass/run-<uuid>`).
- Leave `${base}/build-cache` untouched so Cargo incremental builds and upstream git fetches stay fast.
- If guest removal fails, log a warning or attach to `primary` without masking the main evaluation error.

---

## 3. Full jcode state reset (`tools/scripts/reset_jcode_state.ts` + `just reset-jcode`)

### Purpose

Reset local jcode runtime state back to a clean slate ("as if jcode was never there") while keeping only:

1. **Repo-managed symlinked assets** in `~/.jcode/` (verified via `lstatSync().isSymbolicLink()` and `realpathSync()` pointing inside this catalog repo's `customizations/`):
   - `config.toml`
   - `plugins`
   - `worker-blueprints`
   - `skills`
2. **Private config**:
   - `~/.jcode/config.private.toml`
3. **Authentication and credential files**:
   - In `~/.jcode/`: `auth.json`, `openai-auth.json`, `account-pool.json`, `gemini_oauth.json`, `antigravity_oauth.json`, `google_credentials.json`, `google_oauth.json`, `composio_gmail.json`, `mcp_oauth.json` (and any `*.env` or `*oauth*.json` / `*credentials*.json` / `muse*` auth store matched by an explicit allowlist derived from `jcode-base/src/auth/`)
   - In `~/.config/jcode/` (or `$XDG_CONFIG_HOME/jcode`): `*.env` (`openrouter.env`, `openai.env`, `anthropic.env`, `gemini.env`, `cursor.env`, `azure-openai.env`, `bedrock.env`, etc.)
4. **This repository checkout**:
   - `~/.jcode/source` (checked by canonical path against the repo root, never deleted even if located inside `~/.jcode/`)

### Everything else removed

- All other entries directly under `~/.jcode/`:
  - `sessions/`, `dispatch-operations/`, `extraction-operations/`, `logs/`, `cache/`, `memory/`, `notes/`, `goals/`, `ambient/`, `overnight/`, `client_sessions/`, `last_focused_client_session`, `reload-recovery/`, `reload-traces/`, `reload-context*.json`, `restart-snapshot.json`, `profiles/`, `models/`, `builds/`, `selfdev-build-requests/`, `selfdev-build-locks/`, `ssh-control/`, `ssh_remotes.json`, `devices.json`, `testers.json`, `model-usage-v1.sqlite3`, `catchup*`, `update_metadata.json`, `mobile_sync.json`, `*_oauth_usage.json`, and any leftover `.lock`/`.bak` files
- Runtime temp directories (scoped to the resolved `runtime_dir` / `TMPDIR` / `XDG_RUNTIME_DIR`):
  - `jcode-tool-payloads/`
  - `jcode.sock`, `jcode-daemon.lock`, `jcode.reload`, legacy swarm state, await dependency files, agentgrep context files
- Background task output directory (`<task_dir>`):
  - `*.output`, `*.status.json`, pending files

### UX and safety guards

- Refuse to run if a live `jcode` server process is detected (check `<runtime_dir>/jcode-daemon.lock` / `jcode.sock` active connect or `pgrep`), unless `--force` is passed.
- Support `--dry-run` (lists kept vs. deleted paths with sizes; deletes nothing) and `--yes` (skip interactive confirmation prompt).
## 4. Automatic runtime pruning (new patch `0011-runtime-artifact-cleanup.patch`)

Keep all Rust runtime cleanup in its own dedicated commit/patch rather than folding it into `0008`, so the cleanup policy is self-contained, independently testable, and cheap to carry or drop across upstream releases.

### Patch metadata and commit message

```text
feat: add TTL cleanup for runtime worker artifacts and background tasks

X-Jcode-Patch-Intent: Automatically prune stale runtime tool payloads, terminal dispatch/extraction ledgers, closed worker sessions, and old background task outputs
X-Jcode-Patch-Depends-On: 0008-worker-blueprints-and-policy-driven-dispatch.patch
X-Jcode-Patch-File: 0011-runtime-artifact-cleanup.patch

Patch intent:
Add a non-blocking runtime garbage collector (`server::runtime_gc`) invoked on
server startup (plus a 6-hour periodic sweep for spilled tool payloads) that
prunes stale runtime artifacts by age while leaving active sessions, non-terminal
operations, and user sessions untouched.

Why it exists:
Patch 0008 persists spilled output-guard payloads, dispatch/extraction operation
ledgers, and ephemeral `dispatch-*`/`extract-*` transcripts for crash recovery
and offline evaluation, and upstream `BackgroundTaskManager` leaves completed
`.output`/`.status.json` files on disk unless `bg cleanup` is called manually.
Without bounded retention, long-lived machines accumulate unbounded disk state.
Non-goals: never delete user-owned interactive sessions, active runtime files,
authentication/config files, or recent (<24h/<7d) debugging and eval evidence.

Upstream integration points:
- `jcode_app_core::server` startup path (`crates/jcode-app-core/src/server.rs`)
- `jcode_base::storage::{jcode_dir, runtime_dir}`
- `jcode_base::background::BackgroundTaskManager::global().cleanup(24)`
- Patch 0008 `dispatch-operations/`, `extraction-operations/`, and `jcode-tool-payloads/` layouts

Update guidance:
Preserve the fail-safe invariants: never follow symlinks, skip active in-memory
sessions and locked or non-terminal operation records, never touch session files
outside the `dispatch-` and `extract-` prefixes, and log errors as warnings
without blocking server startup. If upstream adds native GC for background tasks
or sessions, drop the redundant collector pass and keep only the patch-0008
artifact sweep.

Validation:
cargo test -p jcode-app-core server::runtime_gc:: --lib
```

### Implementation details

Add `crates/jcode-app-core/src/server/runtime_gc.rs` and hook it into server startup in `crates/jcode-app-core/src/server.rs` (plus a 6-hour periodic timer for `jcode-tool-payloads/`). All errors are logged as warnings and never fail server startup.

### 4.1 Output-guard spilled payloads (`<runtime_dir>/jcode-tool-payloads/`)

- **Policy:** 24-hour TTL (`DEFAULT_TOOL_PAYLOAD_TTL_SECS = 86_400`).
- **Behavior:** On server startup and every 6 hours, walk `<runtime_dir>/jcode-tool-payloads/<session_id>/`. Remove files whose `mtime` is older than 24h; remove empty `<session_id>/` directories (skipping any `session_id` currently in the server's active `sessions` map).
- **Safety:** Never follow symlinks; check `symlink_metadata()` before unlinking.

### 4.2 Dispatch & extraction operation ledgers (`~/.jcode/dispatch-operations/` & `extraction-operations/`)

- **Policy:** 7-day TTL (`DEFAULT_OPERATION_LEDGER_TTL_SECS = 7 * 86_400`), terminal states only.
- **Behavior:** On server startup, scan `*.json` in `dispatch-operations/` and `extraction-operations/`:
  - Skip files newer than 7 days (`mtime`).
  - Parse state and prune **only** terminal operations:
    - Dispatch: `Phase::Resolved { .. }` or `Phase::Halted { .. }`
    - Extraction: `ExtractionState::Completed` or `ExtractionState::Cancelled`
  - Acquire the sibling `.lock` file non-blockingly (`try_lock()`) before deleting `<hash>.json`, `<hash>.bak` (if present), and `<hash>.lock`. Skip if locked.
  - Also prune orphaned `.lock` / `.bak` files older than 7 days that have no matching `.json` and pass `try_lock()`.

### 4.3 Ephemeral worker & extractor session transcripts (`~/.jcode/sessions/`)

- **Policy:** 7-day TTL (`DEFAULT_WORKER_SESSION_TTL_SECS = 7 * 86_400`), strictly scoped to `dispatch-*` and `extract-*` filenames.
- **Behavior:** On server startup, scan `~/.jcode/sessions/` for regular files whose filename starts with `dispatch-` or `extract-` (never touch any user session file):
  - Skip if `session_id` is currently active in memory.
  - Skip if `mtime` is within 7 days.
  - Remove the session file (and any matching `.bak` / journal sidecar with the same prefix).

### 4.4 Upstream background task files

- **Policy:** 24-hour TTL via existing `jcode_base::background::BackgroundTaskManager::cleanup(24)`.
- **Behavior:** Spawn one background task on server startup calling `BackgroundTaskManager::global().cleanup(24).await`; log removed file count at `debug` level and warnings on error. `cleanup_filtered` already skips `Running` tasks.

---

## 5. Verification plan

1. **Rust tests (`.patched-jcode`, isolated config):**
   - Unit tests in `server::runtime_gc::tests`:
     - Tool payloads: removes >24h files & empty dirs, preserves <24h files and active-session dirs, ignores symlinks.
     - Operation ledgers: removes >7d terminal dispatch/extraction records + `.lock`/`.bak`, preserves non-terminal (`Started`, `Prepared`, `Submitted`) and <7d records.
     - Ephemeral sessions: removes >7d `dispatch-*` / `extract-*` files, preserves <7d files and all non-worker user sessions regardless of age.
     - Background task cleanup integration test verifying >24h completed files are removed while running tasks remain.
2. **Catalog & script tests (`just test-catalog`):**
   - `tools/catalog/test/clean.test.ts`: verifies `--dry-run`, default vs `--all`, lock-refusal when `build.lock` is held, and preservation of `config.toml` / `exclusions/`.
   - `tools/catalog/test/multipass.test.ts`: verifies guest `rm -rf "$run"` is issued in `finally` while `build-cache` is untouched.
   - `tools/scripts/reset_jcode_state.test.ts`: runs against a fake `HOME` + `XDG_CONFIG_HOME` + `TMPDIR` containing symlinked repo assets, `config.private.toml`, auth/key files (`auth.json`, `openai-auth.json`, `openrouter.env`), fake `source/`, and every category of jcode junk — asserts exact preserved set vs. removed set, symlink non-traversal, and `--dry-run` no-op.
3. **Patch validation:**
   - `just snapshot-patches && just validate-patch-files`
   - `just test-patch-file 0011-runtime-artifact-cleanup.patch` (verifies dependency closure on `0008` and runs `server::runtime_gc::`)
   - `just test-catalog`
