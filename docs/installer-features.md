# Installer and update features

Patch `0001-installer-and-fork-updates.patch` customizes the installer and
self-update behavior.

## Release installer PATH opt-in

The release installer keeps shell PATH changes opt-in and will not modify the
user's shell profile unless explicitly requested.

## Self-update repository selection

Fork builds can check and install updates from a selected GitHub repository.
The default repository is `fardjad/jcode`; set `JCODE_UPDATE_REPO` to override
it.
For example, configure the update repository in the environment:

```bash
export JCODE_UPDATE_REPO="OWNER/REPOSITORY"
```

When `JCODE_UPDATE_REPO` is unset, `fardjad/jcode` is used.

On Termux, self-updates always use a checksum-verified release binary from the
selected repository rather than building from source, even when `cargo` is
installed.

For source updates, a reused managed checkout must be clean and its `origin`
must match the selected repository. Otherwise the update stops without changing
the checkout or rewriting its remote.

When saving an update channel, the installer preserves linked configuration
files and private overrides. If it cannot safely update the main configuration,
it leaves the file unchanged and reports the failure.
