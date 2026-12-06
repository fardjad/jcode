# Get started with jcode

This tutorial walks you through installing the patched jcode release, setting
up the catalog customizations, creating a local private configuration file,
and confirming that jcode starts cleanly.

## Prerequisites

Make sure these tools are available on your `PATH`:

- Git and Bun
- On macOS or Linux: `curl`, `tar`, and `sha256sum` or `shasum`
- Optional, for the shipped RTK command transformer hook: `rtk` and Python 3.14
  or newer as `python3`

## 1. Clone the catalog repository

Clone the `personalized` branch to `~/.jcode/source`.

On macOS or Linux:

```bash
git clone --branch personalized https://github.com/fardjad/jcode.git "$HOME/.jcode/source"
cd "$HOME/.jcode/source"
```

On Windows PowerShell:

```powershell
git clone --branch personalized https://github.com/fardjad/jcode.git "$HOME\.jcode\source"
Set-Location "$HOME\.jcode\source"
```

## 2. Install the patched jcode binary

Run the release installer for your platform. The installer downloads the latest
release archive from `fardjad/jcode`, verifies its SHA-256 checksum, installs
the binary, and leaves your shell startup files untouched.

On macOS or Linux:

```bash
bash tools/scripts/install.sh
```

On Windows PowerShell:

```powershell
& .\tools\scripts\install.ps1
```

If the install directory is not already on your `PATH`, the script prints the
command to add `~/.local/bin` on macOS and Linux, or
`%LOCALAPPDATA%\jcode\bin` on Windows. Follow those instructions and open a new
shell if needed.

## 3. Install the catalog customizations

Link the catalog configuration template, plugins, skills, and worker blueprints
into `~/.jcode/`:

```bash
bun tools/scripts/setup_assets.ts
```

This command maps four paths from `customizations/` into `~/.jcode/`:

| Source | Installed destination |
| --- | --- |
| `customizations/config.toml` | `~/.jcode/config.toml` |
| `customizations/plugins/` | `~/.jcode/plugins/` |
| `customizations/skills/` | `~/.jcode/skills/` |
| `customizations/workers/blueprints/` | `~/.jcode/worker-blueprints/` |

By default, `setup_assets.ts` creates symlinks and falls back to copies when
symlinks are unavailable. Pass `--copy` to copy allowlisted assets instead. If
you already manage your own `~/.jcode/config.toml`, setup skips it with a
notice and leaves it untouched.

## 4. Create your local private configuration

Store machine-specific provider routes, model choices, and worker overrides in
`~/.jcode/config.private.toml`. Setup never overwrites this file, and jcode
keeps its values out of `~/.jcode/config.toml`.

Create `~/.jcode/config.private.toml` with a minimal provider configuration.
For example, to use OpenRouter:

```toml
[provider]
allowed_providers = ["openrouter"]
default_provider = "openrouter"
default_model = "openrouter:openai/gpt-4.1"
```

Set your provider API key in the environment before launching jcode, such as
`OPENROUTER_API_KEY` for OpenRouter.

## 5. Verify the installation

Confirm that the binary is on your `PATH` and starts normally:

```bash
jcode --version
```

Then launch an interactive session:

```bash
jcode
```

You should see the jcode TUI open with your configured provider and model.

## Next steps

- Configure provider routes, OpenRouter profiles, Decisions API models, and
  worker blueprint overrides in
  [Configure providers and workers](../how-to/configure-providers-and-workers.md).
- Learn how to upgrade binaries, pin a release tag, or reset local state in
  [Upgrade and reset jcode](../how-to/upgrade-and-reset.md).
- Read why the catalog separates planning from tiered workers in
  [LLM efficiency rationale](../explanation/llm-efficiency.md).
