# Private configuration reference

Patch `0005-private-config.patch` separates local machine-specific settings in
`config.private.toml` from portable settings in `config.toml`.

## File locations

jcode looks for `config.private.toml` beside the logical main configuration
file inside `JCODE_HOME` or `~/.jcode` by default:

| File | Purpose | Managed by `setup_assets.ts` |
| --- | --- | --- |
| `~/.jcode/config.toml` | Portable shared configuration | Yes, unless user-managed |
| `~/.jcode/config.private.toml` | Local private overrides | Never touched by setup |

Both files may be symlinks. Aliasing `config.toml` and `config.private.toml`
to the same underlying file is rejected.

## Precedence and merge semantics

Configuration resolves in this order from lowest to highest precedence:

1. Typed application defaults
2. `~/.jcode/config.toml`
3. `~/.jcode/config.private.toml`
4. Process environment variables

Merge rules when both files define overlapping settings:

| TOML value type | Merge behavior |
| --- | --- |
| Table | Merged recursively by key. A key set in `config.private.toml` overrides only that leaf key and preserves sibling keys from `config.toml`. |
| Array | Replaced whole by the private value rather than concatenated. |
| Scalar | Private value replaces the main value. |

`config.private.toml` loads normally even when `config.toml` does not exist.

## Save isolation and diagnostics

- When jcode saves configuration changes from the TUI, CLI, or installer, it
  writes only to `config.toml`. Private values and environment variable values
  are never written into `config.toml`, and `config.private.toml` bytes are
  never modified by jcode.
- Main-file saves preserve unknown keys and existing symlinks.
- If a change saved to `config.toml` is shadowed by a key in
  `config.private.toml`, jcode reports a notice stating that the private
  override prevents the main change from taking effect, without printing the
  private value.
- jcode watches both `config.toml` and `config.private.toml` and reloads
  configuration when either file changes.
- Switching models inside a session does not overwrite stored defaults in
  either configuration file.
