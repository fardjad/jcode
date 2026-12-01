# Completion and search features

## Completion quality gates

Upstream's `features.todo_gate_digest` setting controls automatic completion
quality checks and defaults to `false`. It is independent of review and judging
settings. Incomplete-work and undelivered-goal reminders use auto-poke instead;
`/poke off` disables both kinds of reminder for the session.
