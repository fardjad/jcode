# LLM efficiency rationale

This catalog treats the coordinator's context window as a scarce, expensive
resource. Rather than running every file search, edit, and test command inside
one frontier-model transcript, the workflow separates planning and judgment
from execution.

## Why coordinator and worker tiering exists

The shipped blueprints divide work across four roles:

| Role | Responsibility |
| --- | --- |
| Coordinator | Owns decomposition, scope, acceptance decisions, and the user-facing result. Delegates execution rather than filling its context with raw logs and source dumps. |
| Routine | Handles bounded, low-ambiguity investigation, localized edits, and verification. |
| Advanced | Handles moderate implementation, debugging, and scoped assistance when Routine hits a capability blocker. |
| Expert | Handles hard reasoning, cross-cutting diagnosis, and scoped assistance when Advanced hits a capability blocker. |

Because models are configured per blueprint in `~/.jcode/config.private.toml`
rather than hardcoded to tiers, tiering alone does not guarantee lower spend.
Delegation adds prompts, dispatch payloads, reports, and occasional follow-up
reads. The goal is to reserve high-capability context for planning and hard
decisions rather than claiming every individual delegated step is cheaper.

## Why bounded output guards and extraction exist

A single verbose test log or grep dump can consume thousands of tokens and
degrade reasoning for the rest of a session. The native output guard in patch
`0008-worker-blueprints-and-policy-driven-dispatch.patch` caps inline tool
output at the blueprint's byte limit, 8192 bytes by default, and spills larger
results to disk without discarding evidence. Workers and coordinators then
pull only the needed facts through `extract` or paginated `follow_up_session`
reads.

Guards have limits: repeated paginated reads can still accumulate context, and
command-output rewriters such as the RTK hook fail open when a command cannot
be rewritten.

## Why end-to-end evaluations are required

A shorter coordinator transcript is not an improvement if total token spend,
wall-clock time, retry counts, or task failure rates get worse. The catalog
evaluates blueprints, plugins, and policy changes on representative end-to-end
scenarios measuring:

- Independent acceptance pass or fail
- Elapsed latency and retry counts
- Total token usage across coordinator and workers
- Provider-reported USD cost when available, leaving unknown cost as unknown

## Related documentation

- [Worker delegation reference](../reference/worker-delegation.md)
- [Plugins reference](../reference/plugins.md)
- [Run worker evaluations](../../maintainers/how-to/run-worker-evaluations.md)
- [Evaluator and fixtures reference](../../maintainers/reference/evaluator-and-fixtures.md)
