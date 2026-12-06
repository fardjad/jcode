# Installer and self-update reference

Patch `0001-installer-and-fork-updates.patch` and the release installers
`tools/scripts/install.sh` and `tools/scripts/install.ps1` control binary
installation, shell `PATH` mutation, and fork self-update routing.

## Catalog release installers

Both scripts download checksum-verified release archives from `fardjad/jcode`,
populate versioned build channels, promote the active launcher, and request
`jcode server reload --force` so a running daemon hands off to the new binary.
Neither script edits shell startup files or modifies persistent `PATH`.

### Unix installer

Script path: `tools/scripts/install.sh`.

Supported platforms: macOS `Darwin` and Linux on `x86_64`, `amd64`, `aarch64`,
and `arm64`. Requires `curl`, `tar`, and `sha256sum` or `shasum`.

Usage:

```bash
bash tools/scripts/install.sh [VERSION]
```

| Parameter or variable | Default | Description |
| --- | --- | --- |
| `VERSION` positional argument | Latest GitHub release | Optional release tag with or without leading `v`, such as `1.4.0` or `v1.4.0`. |
| `JCODE_INSTALL_DIR` | `~/.local/bin` | Directory where the `jcode` launcher symlink is placed. |
| `JCODE_HOME` | `~/.jcode` | Base directory for `builds/versions/<version>`, `builds/stable`, `builds/current`, and `builds/shared-server`. |

Installation layout on Unix:

1. Downloads `jcode-<platform>-<arch>.tar.gz` and `SHA256SUMS` from
   `https://github.com/fardjad/jcode/releases/download/<tag>`.
2. Verifies the SHA-256 digest before extracting.
3. Installs the binary to `$JCODE_HOME/builds/versions/<version>/jcode`.
4. Symlinks `stable/jcode`, `current/jcode`, and `shared-server/jcode` to the
   versioned binary and writes `stable-version`, `current-version`, and
   `shared-server-version`.
5. Symlinks `$JCODE_INSTALL_DIR/jcode` to `builds/current/jcode`.
6. Prints `PATH` instructions if `$JCODE_INSTALL_DIR` is not on `PATH`.

### Windows installer

Script path: `tools/scripts/install.ps1`.

Usage in PowerShell:

```powershell
& .\tools\scripts\install.ps1 [-Version <tag>] [-InstallDir <path>]
```

| Parameter or variable | Default | Description |
| --- | --- | --- |
| `-Version` positional or named | Latest GitHub release | Optional release tag with or without leading `v`. |
| `-InstallDir` | `%LOCALAPPDATA%\jcode\bin` | Directory where `jcode.exe` is installed. |
| `JCODE_HOME` | `%USERPROFILE%\.jcode` | Base directory for `builds\versions\<version>` and channel copies. |

On Windows, the installer copies `jcode.exe` into `versions\<version>`,
`stable`, `current`, `shared-server`, and `-InstallDir`, moving any locked
existing binary aside to `.old` before copying. It never edits the User or
System `Path` environment variable; if `-InstallDir` is missing from `Path`,
it prints the PowerShell command to add it manually.

## Upstream release script PATH opt-in

Patch `0001-installer-and-fork-updates.patch` gates shell profile mutation in
upstream `scripts/install_release.sh` behind explicit opt-in flags:

| Flag or variable | Accepted values | Behavior |
| --- | --- | --- |
| `--configure-path` | Flag | Persists `PATH` updates in shell startup files. |
| `--fast` | Flag | Builds with the `release` profile instead of `release-lto`. May appear before or after `--configure-path`. |
| `JCODE_CONFIGURE_PATH` | `1`, `true`, `yes`, `on` case-insensitively | Enables persistent `PATH` modification without passing `--configure-path`. Any other value leaves startup files untouched. |

Unknown options are rejected with usage output.

## Self-update repository routing

| Environment variable | Default | Description |
| --- | --- | --- |
| `JCODE_UPDATE_REPO` | `fardjad/jcode` | GitHub `OWNER/REPOSITORY` slug used for release discovery, comparison, and main-channel source updates. Validated before use. |

### Termux and source update safety

- On Termux, self-updates always download a checksum-verified release binary
  from the selected repository rather than compiling from source, even when
  `cargo` is installed.
- When reusing a managed source checkout for a source update, the working tree
  must be clean and its `origin` remote must match the selected repository.
  Otherwise the update stops without modifying the checkout or rewriting its
  remote.
- Saving an update channel preserves symlinked configuration files and
  `~/.jcode/config.private.toml`. If the main configuration cannot be updated
  safely, jcode leaves it unchanged and reports the error. A private override
  that shadows the channel setting is reported honestly rather than claimed as
  effective.
