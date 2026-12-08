# Changelog

Changes to the CourtMastr API (`/v1`). Additive changes can ship at any time; see [Versioning](#description/versioning).

## 2026-12-08: documentation

- New developer site with guides, error codes, examples and Test Request.
- Corrected the server URLs: production is `https://courtmastr.com/v1`.
- Partner key scopes are `read`, `sync` and `manage`. A key stored with the old `write` scope works as `manage`.

## 1.0.0: first stable release

- Stable `/v1` contract with partner API keys, member sync, roster import, external IDs and the organization change feed.
