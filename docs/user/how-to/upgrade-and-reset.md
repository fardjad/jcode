# Upgrade and reset jcode

This guide covers upgrading the jcode binary and catalog customizations,
installing a specific release tag, and resetting local jcode runtime state.

## Upgrade the binary and customizations

Pull the latest `personalized` branch in your catalog checkout, run the
installer for your platform, and refresh linked or copied assets.

On macOS or Linux:

```bash
cd "$HOME/.jcode/source"
git pull --ff-only
bash tools/scripts/install.sh
bun tools/scripts/setup_assets.ts
```

On Windows PowerShell:

```powershell
Set-Location "$HOME\.jcode\source"
git pull --ff-only
& .\tools\scripts\install.ps1
bun tools/scripts/setup_assets.ts
```

The release installer promotes the `stable`, `current`, and `shared-server`
channels under `~/.jcode/builds/` and attempts `jcode server reload --force` so
an active daemon hands off to the new binary.

If you previously ran `setup_assets.ts --copy`, re-run it with `--copy` to
refresh copied files. Linked assets update automatically when you pull the
repository.

## Install a pinned release version

To install a specific release tag instead of the latest release, pass the
version argument to the installer. Leading `v` is optional.

On macOS or Linux:

```bash
bash tools/scripts/install.sh v1.4.0
```

On Windows PowerShell:

```powershell
& .\tools\scripts\install.ps1 -Version v1.4.0
```

Passing a version pins only that binary installation. It does not change
`VERSION.txt` or disable self-update checks inside jcode. For fork self-update
repository settings, see [Installer reference](../reference/installer.md).

## Reset local jcode state

Use `tools/scripts/reset_jcode_state.ts` or the `just reset-jcode` alias to
clear local sessions, caches, logs, and runtime socket files while preserving
your private configuration, credentials, symlinked catalog assets, and
repository checkout.

Preview what would be removed without deleting anything:

```bash
bun tools/scripts/reset_jcode_state.ts --dry-run
```

Or via `just`:

```bash
just reset-jcode --dry-run
```

Run the interactive reset and confirm the prompt:

```bash
bun tools/scripts/reset_jcode_state.ts
```

For non-interactive scripts, pass `--yes`. If a jcode process is running, stop
it first or pass `--force` to override the running-process check:

```bash
bun tools/scripts/reset_jcode_state.ts --yes --force
```

### What reset preserves

`reset_jcode_state.ts` keeps:

- `~/.jcode/config.private.toml`
- Auth and credential files: `auth.json`, `openai-auth.json`,
  `account-pool.json`, `gemini_oauth.json`, `antigravity_oauth.json`,
  `google_credentials.json`, `google_oauth.json`, `composio_gmail.json`,
  `mcp_oauth.json`, and `mcp-oauth.json`
- Managed asset symlinks for `config.toml`, `plugins`, `worker-blueprints`, and
  `skills`
- Your catalog repository checkout

### What reset removes

`reset_jcode_state.ts` deletes other state inside `~/.jcode/` such as sessions,
ledgers, caches, and logs, plus runtime files in the system runtime directory:
`jcode-tool-payloads`, `jcode.sock`, `jcode-debug.sock`, `jcode-daemon.lock`,
`jcode.reload`, and entries prefixed with `jcode-await-`, `jcode-agentgrep-`,
or `jcode-swarm-`.
