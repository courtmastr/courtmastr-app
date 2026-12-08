# Migration runbook: rehearsals and nightly shadow

This runbook covers `DYNAMODB_DESIGN.md` 10.2. The design document holds the decisions it implements: O6 (admins),
O7 (Google linking), O9 (freeze), O10 (72 h rollback), O14 (legacy roots), O16 (lazy password migration), O20
(org-less tournaments) and O21 (short PINs).

Every command below runs from the repo root as `npm run migrate -w @courtmastr/services-migrate -- …`, written here
as `migrate …`. Keep every output directory in the migration bucket or under a local scratch directory. They hold
PII (`role-report.json`, `cognito-*.json`, the snapshot), so never commit them or paste them into chat.

## Inputs the owner provides

| Input | Used by | Reference form |
| --- | --- | --- |
| Read-only Firebase service account token (`roles/datastore.viewer` plus storage object viewer) | extract, storage-copy | `--token env:FIREBASE_RO_TOKEN`, from `gcloud auth print-access-token --impersonate-service-account=…` |
| App Storage bucket `courtmaster-v2.firebasestorage.app` (the extract bucket) | extract, storage-copy | `--bucket courtmaster-v2.firebasestorage.app` |
| `firebase auth:export users.json --format=json` (hashes are dropped on read; only a `hasPassword` flag is kept, so password accounts without provider info still migrate lazily) | extract | `--auth-export users.json` |
| Legacy `VOLUNTEER_PIN_SECRET` | transform | `--pin-secret env:VOLUNTEER_PIN_SECRET` |
| New volunteer PIN pepper (SSM `/courtmastr/<env>/volunteer-pin-pepper`) | transform | `--pin-pepper env:VOLUNTEER_PIN_PEPPER` |
| O6 approved platform admin uids, one per line | transform, cognito-export | `--approved-admins approved-admins.txt` |
| Target table, staging AWS credentials | load, parity | `--table courtmastr-staging` (AWS profile from the environment) |
| S3 assets bucket (copy destination) and CloudFront origin | storage-copy, transform | `--bucket …`, `--asset-base-url https://assets…` |
| Firestore write service account (rollback only) | reverse-delta | `--token env:FIREBASE_RW_TOKEN` |

## Local rehearsal (no cloud accounts)

> Retired 2026-12: this rehearsal no longer works. The emulator config, `firebase-tools` and the legacy seed scripts
> were removed after the cutover. The steps below are kept as a record.

This run uses the emulators as the source and DynamoDB Local or the in-process fake as the target.

```bash
pkill -f cloud-firestore-emulator; pkill -f firebase; pkill -f vite; pkill -f 'dev/main'
npx firebase emulators:start --only firestore,auth,storage --project demo-courtmaster &
npm run seed:local && npm run seed:tnf2026:local && npm run seed:history:local && npm run seed:player-identity:local
head -c 32 /dev/urandom | base64 > "$SCRATCH/legacy-pin-secret"          # a throwaway legacy secret
printf 'local-dev-volunteer-pin-pepper-not-a-secret-0001' > "$SCRATCH/pepper"  # the API's local pepper
migrate seed-legacy --pin-secret file:$SCRATCH/legacy-pin-secret
migrate extract --out $SCRATCH/snap
migrate transform --snapshot $SCRATCH/snap --out $SCRATCH/out \
  --pin-secret file:$SCRATCH/legacy-pin-secret --pin-pepper file:$SCRATCH/pepper --asset-base-url http://127.0.0.1:3010/assets
docker run -d --name cm-ddb-local -p 8000:8000 amazon/dynamodb-local:2.5.4 -jar DynamoDBLocal.jar -inMemory -sharedDb
migrate load --items $SCRATCH/out/items.jsonl --table cm-rehearsal --endpoint http://localhost:8000 --execute
migrate load --items $SCRATCH/out/items.jsonl --table cm-rehearsal --endpoint http://localhost:8000 --execute   # rerun: all unchanged
DDB_ENDPOINT=http://localhost:8000 TABLE_NAME=cm-rehearsal npm run api:dev &
migrate parity --snapshot $SCRATCH/snap --api http://127.0.0.1:3010/v1 --dev-token --report $SCRATCH/out/report.json
```

Then spot check through the API:
- `GET /v1/admin/overview` with an admin dev token;
- the legacy organizer's tournament, registrations and matches;
- `POST /v1/public/volunteer-sessions` with the migrated 6-digit PIN, which opens a session;
- the same call for the 4-digit role, which stays disabled.

## 7d dry run (spec 07 section 4)

One command chains every stage: preflight, extract, transform (the validators run inside it), load, parity, Rehearsal A
and B on fresh data, Rehearsal A and B on the migrated data, and the acceptance report. All four rehearsals run at the
same commit, so the report never mixes commits.

```bash
# No credentials: the legacy seed (seed-legacy shapes plus the Rehearsal A setup), built in memory, into an
# in-process API over the in-memory DynamoDB fake. Nothing leaves the machine.
npm run migrate:dry-run -- --out ~/cm-dry-run/seed --races 1

# The real run (7d steps 1, 2 and 4), where the owner inputs live:
npm run migrate:dry-run -- --source firebase --target staging --out ~/cm-dry-run/$(date +%F) \
  --project <prod> --bucket courtmaster-v2.firebasestorage.app --auth-export users.json \
  --approved-admins approved-admins.txt --org <org id> --tournament-slug <slug> \
  --api https://api.staging… --asset-base-url https://assets… --races 50 [--manual manual.json]
```

**Inputs.** Preflight checks all of them first and lists each missing one by flag, environment variable or file path.
It never prints a value, and nothing runs until the list is empty.

| Source or target | Input | Default reference |
| --- | --- | --- |
| `--source firebase` | read-only Firebase token | `--token env:FIREBASE_RO_TOKEN` |
| | legacy PIN secret | `--pin-secret env:VOLUNTEER_PIN_SECRET` |
| | `--project`, `--bucket`, `--auth-export FILE`, `--approved-admins FILE` | none |
| | the migrated tournament the rehearsals use | `--org ID --tournament-slug SLUG` (`--organizer-uid` too on `--target local`) |
| `--target staging` | `--api` (https origin, without `/v1`), `--asset-base-url` | none |
| | the known staging API origin; `--api` must have the same host, and a production host is always refused | `STAGING_API_ORIGIN` |
| | new PIN pepper | `--pin-pepper env:VOLUNTEER_PIN_PEPPER` |
| | parity service user token | `--parity-token env:PARITY_TOKEN` |
| | rehearsal tokens, role to token JSON | `--tokens-env REHEARSAL_TOKENS_JSON` |
| | staging AWS credentials | the AWS profile in the environment |

`--target` accepts `local` or `staging` only. The staging load writes only `courtmastr-staging` (or `--table
courtmastr-staging-<suffix>`) and never overwrites: a changed item is a conflict.

**Reports.** Each stage writes under `--out`: `extract/`, `transform/` (report.md, report.json), `load/load.json`,
`parity/parity.json`, `rehearsal-<a|b>-<fresh|migrated>/` (result.json, result.md) and `acceptance/acceptance-<commit>.md`.
`summary.json` lists every stage with pass or blocked. `--out` must be outside the repository; real-snapshot reports go
to the project files, never into git.

**What blocks.** The run stops at the first blocking stage and names it: a transform with blocking findings (no
items file is written), any load conflict or failure, any parity mismatch, any failed rehearsal step. Warnings and gaps
do not block. The acceptance report reads "incomplete" until the manual values (`--manual`: reconciliations, idle cost,
staff delay) and the latency files are added; rerun `scripts/testing/acceptance-report.mjs` with them.
Exit codes: 0 pass, 1 preflight, 2 blocked.

## Rehearsal 1 (staging, data shape)

Goal: a full run against a production snapshot, with no cutover pressure. It finds every reject and warning while
there is still time to fix the source data.

1. Freeze nothing. Export the Firestore snapshot with the read-only service account:
   `migrate extract --firestore-host https://firestore.googleapis.com --project <prod> --token env:FIREBASE_RO_TOKEN --auth-export users.json --storage-host https://storage.googleapis.com --bucket courtmaster-v2.firebasestorage.app --out s3-sync/snap-r1`.
   About the buckets:
   - `courtmaster-v2.firebasestorage.app` is the app bucket. Today it holds only the 2 legacy public-snapshot JSONs
     (`public-snapshots/*`, referenced by `tournaments/*.publicSnapshot.storageUrl`). AWS regenerates them, so the
     plan marks them `skip_regenerated` and storage-copy is expected to copy 0 objects. No logo or sponsor asset
     lives in Firebase Storage.
   - `courtmaster-v2.appspot.com` holds only Firestore export backups, no app assets. Do not extract it.
2. Run `migrate transform … --out out-r1` without `--approved-admins`, then read `report.md`:
   - **Blocking**:
     - Fix invalid ids, invalid slugs and slug or email collisions in Firestore, or record an owner decision for
       each.
     - `pending_score_events` must be drained at the freeze. Note how many there are now. Events that never
       completed, carry a `processingError` and are older than `--stale-score-event-days` (default 7) are dead:
       they are rejected as `stale_pending_score_event`, listed in the report and do not block. Every other event
       (`pending_score_event`) blocks.
   - **Reported, not blocking**:
     - `mergedPlayers`: duplicate global players with the same email and name, merged into one survivor. Check the
       pairs and the fields that differed (the survivor's values are kept).
     - "Warning: dropped match results": orphan `match_scores` with a result (`orphan_match_score_with_result`) per
       bracket scope. The owner confirms that each regenerated bracket replaced them. Empty orphans
       (`orphan_match_score_empty`) need no action.
   - **O6**: send `role-report.json` to the owner, who returns the approved admin list.
   - **SEC-10** (#318-#321): section `untrustedPlayerLinks` lists global players and roster rows (those carry a
     `tournamentId`) whose legacy `userId` was not carried over, because Firebase Auth does not prove that user
     owns the player's email (`email_mismatch`, `unverified_email`, `no_auth_account`, `no_email`,
     `global_player_unproven`, `row_merged`). A roster row of a legacy global player keeps its link only when that
     player's link is trusted; a row without one, only when its own email proves it. They import
     unlinked and unverified; the player keeps its email claim, so the owner of the address is linked after
     signing in on AWS with a verified email. The markdown "Review: dropped player links" counts them by kind and
     reason. It is a review figure, not a blocker; a large count means many legacy accounts never verified.
     Duplicate players with one email merge only when every carried field is identical (name spelling, skill,
     stats, phone, isActive, createdBy, ...) and at most one has a trusted link (it survives); with none, their raw
     `userId`s must agree and the survivor has no user link. Otherwise `email_collision` blocks.
   - **O21**: `pin-report.json` lists the roles that import disabled. Organizers must set a new 6-8 digit PIN
     before their next event.
   - **O20**: the org-less tournaments and their generated slugs.
   - **O14**: the merged and archived legacy roots, plus conflicts that need a decision.
3. Run `migrate import-files --items out-r1/items.jsonl --out out-r1/import` and import the files into a new, empty
   staging table with `aws dynamodb import-table`. That is the bulk path. Alternatively, run `migrate load … --execute`.
4. Run `migrate storage-copy --manifest out-r1/storage-manifest.jsonl --bucket <staging-assets> --execute`. Today it
   copies 0 objects (the public-snapshot JSONs are regenerated); a non-zero `copy` count means new assets appeared.
5. Point the staging API at the table and run
   `migrate parity --api https://api.staging…/v1 --token env:PARITY_TOKEN --report out-r1/report.json`.
   Every mismatch gets a ticket.
6. Run `migrate cognito-export --snapshot snap-r1 --out out-r1/cognito`. Import it into the staging pool. Then
   test, as described in O7 and O16:
   - a Google sign-in links to the imported user;
   - a password sign-in goes through the Migrate User trigger.
7. Record the timings: extract, transform, import or load, parity. They size the freeze window (O9).

## Rehearsal 2 (staging, dress rehearsal)

Goal: the exact cutover script, timed, with the approved admin list and a fixed source.

1. Apply the source fixes from rehearsal 1. Take a new snapshot.
2. Run the transform with `--approved-admins`. It **must pass** (exit code 0). The `transform` and `load` exit codes
   gate the next step.
3. Run the load into a new table with the checkpoint (`--checkpoint out-r2/load.ckpt`). Kill it halfway on purpose
   and resume it. The resumed run must report `resumedFrom > 0` and no conflicts.
4. Run storage-copy, then parity, which must report 0 mismatches.
5. Run the Cognito import and `admin-group-plan.json`, then `aws cognito-idp admin-add-user-to-group` for each
   `add` entry.
6. Rollback drill: change a few matches and check-ins through the staging API. Then run
   `migrate reverse-delta --table <staging> --cutover <T0> --out out-r2/rd`, review `reverse-delta.jsonl`, and
   commit it with `--execute` to a Firestore **staging** project. Check that the legacy SPA shows the changes.
7. Have the owner approve the freeze window (O9) using the measured timings.

## Nightly shadow (until cutover)

Goal: catch a source drift that would break the cutover, every night, unattended.

```bash
migrate extract --firestore-host https://firestore.googleapis.com --project <prod> --token env:FIREBASE_RO_TOKEN \
  --auth-export users.json --storage-host https://storage.googleapis.com --bucket courtmaster-v2.firebasestorage.app \
  --out snap-$(date +%F)
migrate transform --snapshot snap-$(date +%F) --out out-$(date +%F) --pin-secret env:VOLUNTEER_PIN_SECRET \
  --pin-pepper env:VOLUNTEER_PIN_PEPPER --approved-admins approved-admins.txt --run-at "$(date -u +%FT%T.000Z)"
# exit 2: alert (a new blocking finding). Otherwise diff out-*/report.json against yesterday's and alert on new reject reasons.
migrate load --items out-$(date +%F)/items.jsonl --table courtmastr-shadow-$(date +%F) --confirm-env shadow --execute   # a new throwaway table
migrate parity --snapshot snap-$(date +%F) --api <shadow API>/v1 --token env:PARITY_TOKEN --report out-$(date +%F)/report.json
```

The shadow table is deleted after parity. The shadow run never writes to production and never runs the reverse
delta.

## Cutover and rollback (O9, O10)

1. Freeze Firestore writes. Check that `pending_score_events` holds no event other than stale ones (never
   completed, a `processingError`, older than `--stale-score-event-days`): the transform blocks on any other.
   Take the final snapshot with `--bucket courtmaster-v2.firebasestorage.app`.
2. Run transform, then load or import into the production table, then storage-copy, then parity. Then run the
   Cognito import and the admin group plan. Flip DNS.
3. Owner step (issue 322): run `migrate cognito split-check --user-pool-id <prod pool> --table <prod table> --out <dir
   outside the repo>` (read-only) and share the counts only. After RamC's go, run it again with
   `--apply --confirm-env prod`. It repairs only splits whose Google account owns nothing (`empty`); `has_data` and
   `ambiguous` entries stay for a person to decide. The report holds subs, never emails or names.
4. Record the cutover time `T0` (ISO, UTC).
5. For the next 72 h, a rollback means:
   1. Freeze the API.
   2. Run `migrate reverse-delta --table <prod> --cutover T0 --out rd`, review the plan, then run it again with
      `--execute --token env:FIREBASE_RW_TOKEN`.
   3. Unfreeze Firebase.

### Reverse-delta limits

- Deletions cannot be seen in an item set, so they are not replayed. Withdrawals and status changes are replayed,
  because they are updates.
- Only operational state goes back: tournaments, categories, registrations and their check-ins, tournament players
  (with their contact fields), courts, match state, and the bracket records of scopes that changed. A registration
  or player created after `T0` (a walk-in) is written with all its fields. A checked-in registration goes back as
  `checked_in`, the legacy status fast path.
- Check-ins come from the per-person attendance items (spec 07 decision 11). A changed attendance day becomes
  `dailyCheckIns.<day>` on every registration of that person, with the presence of all its players. Only a
  registration whose players are all present goes back as `checked_in`.
- Items that have no legacy counterpart are not carried back: revisions past 1, the court ledger, league sessions,
  claims, displays, notifications, uploads, volunteer sessions and audit entries. The plan counts them under `skipped`.
- Whether a 72 hour rollback is still wanted is a cutover decision for the owner.
- Users created on AWS after `T0` exist only in Cognito. List them from the pool if a rollback happens.
