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
| `firebase auth:export users.json --format=json` (hashes are dropped on read) | extract | `--auth-export users.json` |
| Legacy `VOLUNTEER_PIN_SECRET` | transform | `--pin-secret env:VOLUNTEER_PIN_SECRET` |
| New volunteer PIN pepper (SSM `/courtmastr/<env>/volunteer-pin-pepper`) | transform | `--pin-pepper env:VOLUNTEER_PIN_PEPPER` |
| O6 approved platform admin uids, one per line | transform, cognito-export | `--approved-admins approved-admins.txt` |
| Target table, staging AWS credentials | load, parity | `--table courtmastr-staging` (AWS profile from the environment) |
| Assets bucket and CloudFront origin | storage-copy, transform | `--bucket …`, `--asset-base-url https://assets…` |
| Firestore write service account (rollback only) | reverse-delta | `--token env:FIREBASE_RW_TOKEN` |

## Local rehearsal (no cloud accounts)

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

## Rehearsal 1 (staging, data shape)

Goal: a full run against a production snapshot, with no cutover pressure. It finds every reject and warning while
there is still time to fix the source data.

1. Freeze nothing. Export the Firestore snapshot with the read-only service account:
   `migrate extract --firestore-host https://firestore.googleapis.com --project <prod> --token env:FIREBASE_RO_TOKEN --auth-export users.json --storage-host https://storage.googleapis.com --bucket <prod>.appspot.com --out s3-sync/snap-r1`.
2. Run `migrate transform … --out out-r1` without `--approved-admins`, then read `report.md`:
   - **Blocking**:
     - Fix invalid ids, invalid slugs and slug or email collisions in Firestore, or record an owner decision for
       each.
     - `pending_score_events` must be empty at the freeze. Note how many there are now.
   - **O6**: send `role-report.json` to the owner, who returns the approved admin list.
   - **O21**: `pin-report.json` lists the roles that import disabled. Organizers must set a new 6-8 digit PIN
     before their next event.
   - **O20**: the org-less tournaments and their generated slugs.
   - **O14**: the merged and archived legacy roots, plus conflicts that need a decision.
3. Run `migrate import-files --items out-r1/items.jsonl --out out-r1/import` and import the files into a new, empty
   staging table with `aws dynamodb import-table`. That is the bulk path. Alternatively, run `migrate load … --execute`.
4. Run `migrate storage-copy --manifest out-r1/storage-manifest.jsonl --bucket <staging-assets> --execute`.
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
  --auth-export users.json --out snap-$(date +%F)
migrate transform --snapshot snap-$(date +%F) --out out-$(date +%F) --pin-secret env:VOLUNTEER_PIN_SECRET \
  --pin-pepper env:VOLUNTEER_PIN_PEPPER --approved-admins approved-admins.txt --run-at "$(date -u +%FT%T.000Z)"
# exit 2: alert (a new blocking finding). Otherwise diff out-*/report.json against yesterday's and alert on new reject reasons.
migrate load --items out-$(date +%F)/items.jsonl --table courtmastr-shadow-$(date +%F) --execute   # a new throwaway table
migrate parity --snapshot snap-$(date +%F) --api <shadow API>/v1 --token env:PARITY_TOKEN --report out-$(date +%F)/report.json
```

The shadow table is deleted after parity. The shadow run never writes to production and never runs the reverse
delta.

## Cutover and rollback (O9, O10)

1. Freeze Firestore writes. Check that `pending_score_events` is empty. Take the final snapshot.
2. Run transform, then load or import into the production table, then storage-copy, then parity. Then run the
   Cognito import and the admin group plan. Flip DNS.
3. Record the cutover time `T0` (ISO, UTC).
4. For the next 72 h, a rollback means:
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
- Items that have no legacy counterpart are not carried back: notifications, uploads, volunteer sessions and audit
  entries. The plan counts them under `skipped`.
- Users created on AWS after `T0` exist only in Cognito. List them from the pool if a rollback happens.
