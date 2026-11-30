# Handoff from rebuild thread (2026-11-30 19:15Z)

## State
- Never commit/restore: e2e/.auth/admin.json, e2e/.auth/scorekeeper.json, e2e/.test-data.json.
- Merged + staging: slice 0 (PR 324), slice 1 (PR 325). PR 326 (slice 2a server) auto-merges after final CI.
- One writer at a time in this checkout. Planner/verifier read only while builder writes.

## Left for slice 2 after 326
2. Spec 01 live scores (gate: 95% <2s, none >5s on staging).
3. Spec 02 floor screens, then Rehearsal A steps 1 and 3 on staging.
4. Drift reports once at slice end: root, docs, docs/releases, infra/terraform/aws, packages/domain, scripts/seed, services/migrate.

## Pitfalls
- CI Build runs `npx vue-tsc -b` and `npm run build` in apps/mobile; `npm run type-check` is looser. Run CI commands locally before push.
- Open PRs as draft, then mark ready (heavy suites run only when ready; API integration 15-20 min).
- Contract change needs `api-breaking` label. `gh pr edit` fails; use `gh api repos/courtmastr/courtmastr-app/issues/<n>/labels -f "labels[]=..."` (same for assignees).
- Flaky: partner-sandbox "usage counters", e7-realtime under load, bulk-journal-recovery beforeAll. Re-run once first.
- Drift gate OFF via .claude/settings.local.json (RamC-created).
- `graphify-out/` not git-ignored: don't run `graphify update` before commit; add files by path, never `git add -A`.
- Guards block force push, git stash, destructive git.
- Local e2e: unset AWS credential vars or local API won't start.

## Open items for planner
- Legacy roster rows without global player use roster id as person (fix in migration).
- Reverse-delta rollback doesn't carry attendance items.
- Org admins don't get conflictingMatchId in cross-tournament blockers.
- Volunteer bib change/release returns 401 not 403.
- Attendance-vs-call race proven only on in-process fake, not real DynamoDB.
- Offered, unanswered: race suite 10 runs on PRs, 50 nightly (verify 10 catches planted bugs).
- Staging defects queued: stale service worker after deploy (slice 6); Settings rest shows 15 when 0 (slice 6); re-planning published matches blanks public times (slice 3); two blob: CSP blocks on public page.

## Rulings (RamC seen, no objection)
present-only counts; called/on-court can't be un-checked-in; walkover = played+won, no points; starting a match claims players and runs checks; requireCheckIn setting off by default; other-tournament callers see only "busy in another competition"; no complete/archive/delete while a match is called or live; check-in undo is person-level.

## Records
- Delivery plan: artifact St99W2SjpUg2s8EGGB9S3R ("Delivery plan" tab).
- Repo docs: docs/architecture/aws/COMPETITION_CORE.md, DYNAMODB_DESIGN.md; rules in packages/domain/src/{planning,floor,results,league}.
- Specs: this folder (01 live scores, 02 floor screens, 03 venue/court calendar).
- Out of scope without RamC: prod AWS, Firebase shutdown, courtmastr.com DNS.
