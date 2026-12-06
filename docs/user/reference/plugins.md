# Plugins reference

Catalog plugins live under `customizations/plugins/` and are installed into
`~/.jcode/plugins/` by `bun tools/scripts/setup_assets.ts`.

## RTK command transformer

`customizations/plugins/rtk/rtk-transform` is a Python adapter for
[RTK](https://github.com/rtk-ai/rtk), installed at
`~/.jcode/plugins/rtk/rtk-transform`. It is a behavioral port of RTK's
OpenCode hook `hooks/opencode/rtk.ts` adapted to jcode's `pre_tool_transform`
hook event.

### Requirements

- Python 3.14 or newer available as `python3` on `PATH`
- `rtk` installed on `PATH`
- jcode v0.89 or newer, which supplies the upstream `pre_tool_transform` hook
  in `crates/jcode-base/src/hooks.rs` and
  `crates/jcode-app-core/src/tool/mod.rs`

### Configuration

`customizations/config.toml` enables the hook by default. To configure it
explicitly in `~/.jcode/config.toml` or `~/.jcode/config.private.toml`:

```toml
[hooks]
pre_tool_transform = ["python3 ~/.jcode/plugins/rtk/rtk-transform"]
```

### Runtime behavior

1. Checks that `python3` is 3.14 or newer; exits with status 1 and a stderr
   message if older.
2. Reads one tool-input JSON object from `stdin`.
3. Inspects `JCODE_HOOK_TOOL_NAME`. Because jcode has no separate `shell`
   tool, the adapter handles only `bash` calls and exits silently for all
   other tools.
4. Runs `rtk rewrite <command>` with a 0.4-second timeout and no `stdin`.
5. Outputs replacement tool-input JSON only when `rtk rewrite` returns a
   non-empty command different from the original.
6. Fails open silently on JSON parse errors, missing `rtk`, timeouts, or
   unchanged commands so jcode retains the original `bash` input.

### Isolated contract test

Run the plugin's contract test suite from the catalog repository root with an
isolated configuration environment:

```bash
bun tools/scripts/isolate_config.ts -- python3 customizations/plugins/rtk/test_rtk_transform.py
```
