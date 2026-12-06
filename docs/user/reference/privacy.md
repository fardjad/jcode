# Privacy and hosted-feature controls reference

Patch `0004-disable-hosted-and-promotional-features.patch` gates off managed
hosted services, telemetry, promotional surfaces, and automatic onboarding
while preserving user-owned providers and self-hosted endpoints. Code remains
in place behind gates rather than deleted.

## Gated features and replacement behavior

| Area | Gated feature | Behavior in patched jcode |
| --- | --- | --- |
| Telemetry | Usage telemetry and account-email telemetry | Forced off. No telemetry is collected, displayed, or sent, even when `JCODE_NO_TELEMETRY=0` is set or the `telemetry_share_accounts_v1` opt-in marker exists. |
| Hosted provider | `jcode` hosted provider family | Always denied, even if `"jcode"` is listed in `[provider].allowed_providers`. |
| Hosted accounts | Account, subscription, billing, upgrade, and marketing UI and commands | Hidden in the UI and rejected if invoked. |
| Managed serverless and gateway | Managed HTTPS serverless startup, hosted BYOK and grant bootstrap, direct `SERVERLESS_GRANT_ENV` activation during `serve`, and raw gateway startup, recovery, and dashboard polling | Rejected. |
| Mobile sync | Default jcode-hosted mobile sync endpoint and automatic connection to `jcode-cloud` in the picker | Disabled by default. Explicitly configured custom API endpoints and the direct URL API remain available. |
| Sponsored tools | `compile_remote` and sponsored integration tools | Not registered; sponsors are forced off. |
| Automatic onboarding | Automatic first-run onboarding | Never starts automatically. Manual onboarding rehearsal remains available, and login import requires an explicit Continue confirmation. |
| Jade cloud and relay | Jade cloud sessions, Jade relay, and `/remote` cloud sales link | Hidden, rejected, and never started. Local `/remote`, `/cloud`, and `/local` commands remain available. |

## Preserved functionality

- Jev continues to run against the user's own configured providers and never
  routes through the jcode gateway.
- Direct user-provider vault imports and the stdio exec-worker remain
  available.
- Custom mobile sync URLs configured explicitly by the user remain functional.
