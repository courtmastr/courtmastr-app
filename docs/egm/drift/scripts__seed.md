## scripts/seed/README.md

- [wording] README:56 says TNF 2025 has "5 categories" but the table (README:58-63) lists 4. Code seeds 5, including `Special Category` (SPEC): `scripts/seed/tnf2025-core.ts:137-146`.
- [contract] README:264 says production seeds have no prerequisites and create the admin automatically. `demo-prod.ts` (via `scripts/seed/demo-core.ts:189-192`) throws unless the operator already exists with role `admin`. README:150 states this rule itself, so the two sections contradict each other.
- [undocumented] The Files list (README:7-31) omits these files: `api-e2e.ts`, `demo-api.ts`, `demo-accounts.json` (staging Cognito demo accounts), `brackets-storage.ts`, `brackets-storage-utils.ts`, `history-test-core.ts`, `history-test-local.ts`, `fix-tnf2026-wd-prod.ts`, `fix-tnf2026-md-prod.ts`, `fix-tnf2026-mxd-prod.ts`.
- [undocumented] The Commands section omits the scripts in package.json:55-57 (`seed:fix-tnf2026-{wd,md,mxd}:prod`) and package.json:59 (`seed:history:local`), which run files in this folder.
- [undocumented] `local.ts:84-96` also creates the `mcia-organizer@courtmastr.com` user (password `mcia123`) and a MCIA org with slug `mcia`. The README login table (README:268-275) lists neither.
- [undocumented] `tnf2025-local.ts:44-45` also creates `tnf-organizer@courtmastr.com`. README:274 lists the creators as `tnf2026-*` and `production.ts` only.
