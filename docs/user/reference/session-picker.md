# Session picker reference

Patches `0002-session-picker-ctrl-d-delete.patch` and
`0003-session-picker-sort-order.patch` add keyboard deletion and configurable
sort ordering to the interactive session picker.

## Sort order configuration

Set `[display].session_picker_sort` in `~/.jcode/config.toml` or override it
in `~/.jcode/config.private.toml`:

```toml
[display]
session_picker_sort = "recent"
```

| Value | Sort behavior |
| --- | --- |
| `"recent"` | Default. Orders sessions by `display.resume_time`, which uses the latest message timestamp by default. |
| `"created"` | Orders sessions by session creation timestamp. |
| `"name"` | Orders sessions alphabetically by session name. |

Behavior notes:

- Active search filtering takes precedence over `session_picker_sort` so search
  relevance determines result order while typing a query.
- The timestamp displayed beside each entry continues to follow
  `display.resume_time` regardless of the selected sort mode.
- To scope the picker to the current project on open, use upstream
  `[display].resume_project_scope = true`.

## Deleting sessions with Ctrl+D

Inside the session picker, press `Ctrl+D` to delete the currently highlighted
session without leaving the picker.

| Session type | Supported by `Ctrl+D` |
| --- | --- |
| Local jcode sessions | Yes |
| Supported local external transcripts | Yes |
| Cloud sessions | No |
| OpenCode sessions | No |

Unsupported session types remain untouched when `Ctrl+D` is pressed.
