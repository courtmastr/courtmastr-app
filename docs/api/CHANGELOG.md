# Changelog

Changes to the CourtMastr API (`/v1`). Additive changes can ship at any time; see [Versioning](#description/versioning).

## 2026-12-08: documentation

- New developer site with guides, error codes, examples and Test Request.
- Corrected the server URLs: production is `https://courtmastr.com/v1`.
- Partner key scopes are `read`, `sync` and `manage`. A key stored with the old `write` scope works as `manage`.

## 2026-12-08: partner keys

- Live and test keys: production issues `cmk_live_` keys and staging `cmk_test_` keys, and each works only where it was issued. Older `cmk_` keys keep working where they were issued. Credentials now show their `mode`.
- Partner keys need the partner API in the organization's plan. A downgraded or suspended organization's keys are kept and answer `403 PARTNER_API_NOT_IN_PLAN` or `403 ORG_SUSPENDED` until it is restored.
- Scheduling for partners moves to the venue-day operations: `manage` keys can place, remove, lock, preview, generate, publish and unpublish slots, and any key can read a venue day. The deprecated schedule operations (`updateMatchSchedule`, `unscheduleMatch`, `generateSchedule`, `clearSchedule`, `publishSchedule`) no longer accept partner keys. No partner was using them.

## 1.0.0: first stable release

- Stable `/v1` contract with partner API keys, member sync, roster import, external IDs and the organization change feed.
