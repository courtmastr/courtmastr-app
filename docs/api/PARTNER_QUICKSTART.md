# Partner quickstart

For facility, booking and middleware systems that push members and event rosters into CourtMastr. CourtReserve
clubs connect through a CourtMastr-side connector that pulls from CourtReserve with the club's key instead
(design: `docs/integrations/COURTRESERVE_CONNECTOR.md`); that connector uses the same rules as this API.

- Reference: `https://<web app host>/developers/` (operations a partner key can call, generated from the spec)
- Machine-readable spec: `https://<web app host>/developers/openapi.yaml`
- Base URL: `https://api.courtmastr.app/v1` (production), `https://api.staging.courtmastr.app/v1` (staging)
- Compatibility promise: [COMPATIBILITY.md](COMPATIBILITY.md)

## 1. Get credentials

**Sandbox.** We create a sandbox organization with demo data and send you a sync key and a read key:

```bash
COURTMASTR_API_URL=https://api.staging.courtmastr.app \
COURTMASTR_ADMIN_TOKEN=<platform admin access token> \
npm run partner:sandbox -- --label <partner-name>
```

The command prints the org id, the demo tournament, court and registration ids, and both keys. Keys are shown
once. Use system name `sandbox` for external IDs in the sandbox.

**Production.** The facility's CourtMastr org admin creates a key in the app (or with
`POST /v1/orgs/{orgId}/partner-credentials`, body `{"name": "CourtReserve", "scope": "sync"}`) and gives it to
you. A key reaches that one organization only. Scopes are ordered `read` < `sync` < `manage`. `read` keys call
GET operations. `sync` keys (the default for facility software) also sync members and rosters and create or update
tournaments, categories, courts, players and registrations. `manage` keys can do what an organizer can do,
including deletes, brackets, scheduling and score corrections; ask for one only if you need it. Partner keys never see player email or phone.

## 2. First call

```bash
export CM=https://api.staging.courtmastr.app/v1
export KEY='cmk_<credentialId>.<secret>'
curl -s "$CM/orgs/$ORG/tournaments" -H "Authorization: Bearer $KEY"
```

`401` means the key is wrong, rotated or revoked. `403` means the key is valid but not for this organization or
scope. `429` means the key used its quota of 600 requests per minute; wait for `Retry-After` seconds.

## 3. Sync members

Send up to 100 members per call, keyed by your member ID; split a larger club into pages. The call is safe to
repeat: the second run of the same batch creates nothing.

```bash
curl -s -X POST "$CM/orgs/$ORG/players/upserts" -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{
  "players": [
    { "externalRef": { "system": "courtreserve", "externalId": "m-1001" },
      "firstName": "Ana", "lastName": "Lee", "email": "ana@example.com", "skillLevel": 6 }
  ] }'
```

Each row comes back as `created`, `updated`, `unchanged` or `failed` with a `code`. The names and skill you send
are your organization's member record. CourtMastr players are shared across clubs, so the first sync links the
member to the player who holds that email, or creates one, and says `created` either way. Your sync changes the
player's own profile only for a player it created who has not claimed a login. Add `"dryRun": true` to preview;
a dry run returns no player IDs. Email is optional and not unique: your member ID is the key. Members who share
an email (a parent and juniors on one family account) each get their own player, and a sync never changes an email.

## 4. Import an event roster

Create the event once with your event ID, then import registrations with `mode: upsert` as often as you like:

```bash
curl -s -X POST "$CM/tournaments" -H "Authorization: Bearer $KEY" -H "Idempotency-Key: $(uuidgen)" \
  -H 'content-type: application/json' -d '{ "name": "Winter Open", "format": "single_elimination",
  "startDate": "2027-01-16T14:00:00Z", "endDate": "2027-01-17T23:00:00Z", "orgId": "'$ORG'",
  "externalRefs": [{ "system": "courtreserve", "externalId": "evt-77" }] }'

curl -s -X POST "$CM/tournaments/$T/registrations/imports" -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: $(uuidgen)" -H 'content-type: application/json' -d '{
  "mode": "upsert",
  "rows": [
    { "categoryName": "Open Singles", "firstName": "Ana", "lastName": "Lee", "email": "ana@example.com",
      "externalRef": { "system": "courtreserve", "externalId": "reg-5001" },
      "paymentStatus": "paid",
      "payment": { "amountMinor": 2500, "currency": "USD", "externalPaymentId": "ch_123" } }
  ] }'
```

Send at most 100 rows per call (`422 TOO_MANY_ROWS` above that). Name the player by your member ID with
`"player": { "externalRef": {...} }` (and `"partner"` for doubles): the registration then uses that member's
CourtMastr player, so family members who share an email stay separate (`MEMBER_NOT_FOUND` until the member sync has
seen them). In `upsert` mode a row whose `externalRef` already names a registration updates its team name and
payment fields, and `"status": "withdrawn"` withdraws it when the booking is cancelled or refunded. Everything else
is created. `results` has one entry per row with its `registrationId`; one bad row never stops the import.

## 5. Find records by your IDs

```bash
curl -s "$CM/orgs/$ORG/external-refs/tournament/courtreserve/evt-77" -H "Authorization: Bearer $KEY"
# {"entityType":"tournament","entityId":"01J...","href":"/v1/tournaments/01J...", ...}
```

Entity types: `tournament`, `court`, `registration`, `player`, `catalog_court`. External IDs are unique per
organization, entity type and system. Court IDs are unique per tournament, so every event can use your facility's
court IDs; look a court up with `?tournamentId=$T`. Courts and tournaments take `externalRefs` when you create them.

Map your courts once: `POST /orgs/{orgId}/courts` adds a court to your organization's catalogue with your resource
ID (`catalog_court`, unique per organization), and `POST /tournaments/{tournamentId}/courts/from-catalog` gives an
event one court per active catalogue court, each linked by `catalogCourtId`.

List your IDs, or go from a CourtMastr ID back to yours (for example a match participant's registration, or a
player returned by the member sync):

```bash
curl -s "$CM/orgs/$ORG/external-refs?entityType=player&system=courtreserve&limit=100" -H "Authorization: Bearer $KEY"
curl -s "$CM/orgs/$ORG/external-refs?entityType=registration&entityId=$REG" -H "Authorization: Bearer $KEY"
```

A record has at most one ID per system. Players have no `href`: partner keys read players through registrations.

## 6. Hold your courts for the event

`GET /tournaments/{tournamentId}/court-blocks` turns the published schedule into coarse court blocks (per court,
padded, with your court IDs), so your calendar can hold the courts instead of taking one reservation per match.
A court without IDs of its own carries those of its catalogue court, and each block names `catalogCourtId`.
Diff the blocks on each `court.*`, `match.*` or `schedule.*` event and create, move or cancel your reservations.

Calendar apps can subscribe to the published schedule without a key: `/public/tournaments/{slug}/schedule.ics`
(iCalendar) and `schedule.csv` (court, start, end, match), each with `?courtId=` for one court.

## Keeping in sync without webhooks

CourtMastr webhooks are not available yet. Poll the org change feed instead: one call returns every change to the
organization's tournaments, categories, courts, registrations, matches and schedule, deletes included, oldest
first. Keep `nextCursor` and pass it as `after` next time; dedupe on `eventKey`. Events are kept 30 days and appear a few
seconds after the change.

```bash
curl -s "$CM/orgs/$ORG/events?after=$CURSOR&limit=100" -H "Authorization: Bearer $KEY"
# {"items":[{"eventKey":"...","type":"registration.updated","entityType":"registration","entityId":"01J...","tournamentId":"01J...","at":"..."}],"nextCursor":"..."}
```

Then read only what changed. Without the feed:

- Members: run the member sync on your own change feed, or nightly with the full list.
- Event rosters: re-run the roster import when a registration changes, or every few minutes while registration is
  open. Stop once the draw is made.
- Results: poll `GET /tournaments/{tournamentId}/matches` (and the standings routes) at most once a minute while
  the event runs.

## Good citizenship

- Send `Idempotency-Key` (a UUID) on writes and reuse it when you retry the same request.
- Back off on `429` and `5xx` with exponential delay and jitter.
- Use `dryRun` while you build. Use the sandbox organization, never a facility's live org, for testing.
