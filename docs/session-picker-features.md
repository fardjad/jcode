# Session picker features

These settings require catalog patches
`0002-session-picker-ctrl-d-delete.patch` and
`0003-session-picker-sort-order.patch` to be applied.

jcode reads user configuration from `~/.jcode/config.toml`.

## Session picker sort order

Control how the session picker orders sessions with
`[display].session_picker_sort`.

```toml
[display]
session_picker_sort = "recent"
```

Supported values:

```text
recent    Sort by display.resume_time (message time by default).
created   Sort by session creation time.
name      Sort alphabetically.
```

Search relevance takes priority over the selected sort. The displayed time
continues to follow `display.resume_time` for every sort mode.

To open the picker scoped to the current project, use upstream's
`resume_project_scope = true` setting.

## Delete sessions from the picker

Press `Ctrl+D` to delete a supported local session or external transcript
without leaving the picker. Cloud and OpenCode sessions cannot be deleted
through this shortcut.
