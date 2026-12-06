# Runtime artifact cleanup reference

Patch `0011-runtime-artifact-cleanup.patch` runs automatic TTL garbage
collection for temporary worker and background-task runtime artifacts while
preserving active sessions, non-terminal operations, and user-owned sessions.

## Artifact classes, paths, and TTLs

| Artifact class | Location | Default TTL | Eligibility rules |
| --- | --- | --- | --- |
| Spilled tool payloads | `<runtime_dir>/jcode-tool-payloads/<session_id>/` | 24 hours | Skips active session directories and never follows symlinks outside the payload root. Removes expired files and empty session directories. |
| Dispatch operation ledgers | `~/.jcode/dispatch-operations/` | 7 days | Removes expired `.json` ledgers and sibling `.lock` or `.bak` files only when ledger state is terminal, meaning `resolved` or `halted`, and not currently locked. |
| Extraction operation ledgers | `~/.jcode/extraction-operations/` | 7 days | Removes expired `.json` ledgers and sibling `.lock` or `.bak` files only when ledger state is terminal, meaning `resolved` or `cancelled`, and not currently locked. |
| Worker and extractor sessions | `~/.jcode/sessions/` | 7 days | Matches only files prefixed with `dispatch-` or `extract-` that are not in the active session set. User-owned sessions are never pruned. |
| Background task outputs | Managed by `jcode` background runner | 24 hours | Cleaned via `background::global().cleanup(24)` for completed tasks older than 24 hours. |

## Execution schedule

- On server startup, jcode runs one asynchronous pass covering all five
  artifact classes.
- Every 6 hours while the server remains running, jcode sweeps
  `<runtime_dir>/jcode-tool-payloads/`.

Cleanup runs in the background and does not block interactive startup or active
tool calls. To clear runtime artifacts and local state immediately on demand,
see [Upgrade and reset jcode](../how-to/upgrade-and-reset.md).
