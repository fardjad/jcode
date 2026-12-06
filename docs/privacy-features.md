# Privacy and hosted-feature controls

Patch
`0004-disable-hosted-and-promotional-features.patch`
keeps managed hosted services and telemetry present in the code but inactive.
It gates managed account and promotional paths while preserving user-provider
and own-host functionality.

## Telemetry inactive

Telemetry code remains present but is forced off. No telemetry is collected,
shown, or sent, including when `JCODE_NO_TELEMETRY=0` is set. Account-email
telemetry stays off even when the `telemetry_share_accounts_v1` opt-in marker is
present.

## Hosted subscription and account surfaces

Hosted account and subscription paths remain in the code but are hidden and
rejected:

- Account, subscription, billing, upgrade, and marketing surfaces are hidden
  and rejected.
- The jcode hosted provider is always denied, even when listed in
  `allowed_providers`.
- Managed HTTPS serverless startup, hosted BYOK and grant bootstrap, direct
  `SERVERLESS_GRANT_ENV` activation during `serve`, and raw gateway startup,
  recovery, and dashboard polling are rejected.
- Jev continues to work with the user's own providers and never routes through
  the jcode gateway. Direct user-provider vault imports and the stdio
  exec-worker remain available.

## Mobile sync

Automatic mobile sync does not use the default jcode-hosted endpoint. An
explicitly configured custom API endpoint and the direct URL API remain
available; a custom URL can still point to jcode-hosted infrastructure. The
picker does not automatically connect to the managed `jcode-cloud` host.

## Sponsored discovery inactive

The `compile_remote` and sponsored integration tools are not registered, and
sponsors are forced off.

## Automatic onboarding inactive

Automatic onboarding never starts. Manual onboarding rehearsal remains
available, and login import requires an explicit Continue.

## Direct endpoint routing

Jev uses the user's own providers, never the jcode gateway. Jade cloud sessions
and the Jade relay are hidden, rejected, and never started. The `/remote` cloud
sales link is hidden, while local `/remote`, `/cloud`, and `/local` remain
available.
