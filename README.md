# jcode personalizations

This soft fork of [jcode](https://github.com/1jehuang/jcode) carries a small
catalog of patches and customizations on top of stable upstream releases. It
includes worker blueprints, plugins, skills, and tools to maintain and evaluate
them.

## Quick install

Install the patched binary directly, then follow the
[get started tutorial](docs/user/tutorials/get-started.md) to set up plugins,
skills, worker blueprints, and configuration.

**macOS or Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/fardjad/jcode/personalized/tools/scripts/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/fardjad/jcode/personalized/tools/scripts/install.ps1 | iex
```

## User documentation

### Tutorials

- [Get started](docs/user/tutorials/get-started.md): install the binary and
  customizations and verify your setup.

### How-to guides

- [Configure providers and workers](docs/user/how-to/configure-providers-and-workers.md):
  set up provider routing, private config, and worker blueprints.
- [Upgrade and reset](docs/user/how-to/upgrade-and-reset.md): upgrade the
  binary and customizations together or reset local state safely.

### Reference

- [Installer](docs/user/reference/installer.md)
- [Session picker](docs/user/reference/session-picker.md)
- [Privacy](docs/user/reference/privacy.md)
- [Private config](docs/user/reference/private-config.md)
- [Providers](docs/user/reference/providers.md)
- [Runtime cleanup](docs/user/reference/runtime-cleanup.md)
- [Worker delegation](docs/user/reference/worker-delegation.md)
- [Plugins](docs/user/reference/plugins.md)

### Explanation

- [LLM efficiency](docs/user/explanation/llm-efficiency.md): how worker routing,
  RTK compression, and output guards reduce token spend.

## Maintainer documentation

- [Run worker evaluations](docs/maintainers/how-to/run-worker-evaluations.md):
  prepare the SDK, configure settings, run local or Multipass evaluations, and
  clean disposable artifacts.
- [Evaluator and fixtures reference](docs/maintainers/reference/evaluator-and-fixtures.md):
  CLI flags, settings schema, blind sandbox isolation, scenarios, and output
  artifacts.

## Contributing and workflows

See [AGENTS.md](AGENTS.md) for catalog rules, patch design conventions, and
workflow skills (`/patch-workflow`, `/plan-upstream-sync`,
`/evaluate-worker-blueprints`). Run `just help` or
`bun tools/catalog/src/cli.ts --help` to list developer commands.
