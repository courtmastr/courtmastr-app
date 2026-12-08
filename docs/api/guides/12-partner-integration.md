## Partner integration guide

For facility, booking and middleware software that pushes members and event rosters into CourtMastr and reads results back. Everything here uses a partner API key (`sync` scope unless noted).

### Credentials

- **Sandbox.** CourtMastr creates a sandbox organization on staging with demo data, and sends you a `sync` key and a `read` key. Both are test keys (`cmk_test_`) and work only on staging. Use the external ID system name `sandbox` there.
- **Production.** The club's CourtMastr organization admin creates a live key (`cmk_live_`) and gives it to you. One key reaches one organization. The club's plan must include the partner API; if the club is downgraded or suspended, your requests get `403 PARTNER_API_NOT_IN_PLAN` or `403 ORG_SUSPENDED` until it is restored, and the same key then works again. Don't treat those two as a broken key.

### Your IDs, our IDs

Every record you create can carry your own ID as an external reference: `{ "system": "<your-system>", "externalId": "<your id>" }`. The system name is lower case, such as `courtreserve`. External IDs are unique per organization, record type and system. A record has at most one ID per system.

Look a record up by your ID:

```bash
curl "$CM/orgs/$ORG/external-refs/tournament/courtreserve/evt-77" -H "Authorization: Bearer $KEY"
```

```json
{ "entityType": "tournament", "entityId": "01JD7Q8R5W2X9K3M4N6P8S0T2V", "system": "courtreserve", "externalId": "evt-77", "href": "/v1/tournaments/01JD7Q8R5W2X9K3M4N6P8S0T2V" }
```

Record types: `tournament`, `court`, `registration`, `player`. Court IDs are unique per tournament, so add `?tournamentId=` when you look up a court. `GET /orgs/$ORG/external-refs?entityType=registration&entityId=$REG` goes the other way, from our ID to yours.

### 1. Sync members

`POST /orgs/$ORG/players/upserts` takes up to 100 members per call, keyed by your member ID. Running the same batch twice creates nothing the second time.

<!-- validate: upsertOrgPlayers -->
```json
{
  "players": [
    { "externalRef": { "system": "courtreserve", "externalId": "m-1001" }, "firstName": "Ana", "lastName": "Lee", "email": "ana.lee@example.com", "skillLevel": 6 }
  ]
}
```

Each row comes back as `created`, `updated`, `unchanged` or `failed` with a `code`. Add `"dryRun": true` to preview without writing.

- Your member ID is the key. Email is optional and not unique: family members who share one email each get their own player.
- CourtMastr players are shared across clubs. The first sync links your member to the player who holds that email, or creates one.
- A sync changes a player's own profile only if your sync created it and nobody has claimed it with a login. It never changes an email.

### 2. Create the event

Create the tournament once, with your event ID:

<!-- validate: createTournament -->
```json
{
  "orgId": "01JD7Q6Z7Y8X9W0V1T2S3R4Q5P",
  "name": "Winter Open",
  "format": "single_elimination",
  "startDate": "2027-01-16T14:00:00Z",
  "endDate": "2027-01-17T23:00:00Z",
  "externalRefs": [ { "system": "courtreserve", "externalId": "evt-77" } ]
}
```

Courts take `externalRefs` too, so each event can use your facility's court IDs.

### 3. Import the roster

`POST /tournaments/$T/registrations/imports` with `"mode": "upsert"` can run as often as you like. At most 100 rows per call.

<!-- validate: importRegistrations -->
```json
{
  "mode": "upsert",
  "rows": [
    {
      "categoryName": "Open Singles",
      "firstName": "Ana",
      "lastName": "Lee",
      "player": { "externalRef": { "system": "courtreserve", "externalId": "m-1001" } },
      "externalRef": { "system": "courtreserve", "externalId": "reg-5001" },
      "paymentStatus": "paid",
      "payment": { "amountMinor": 2500, "currency": "USD", "externalPaymentId": "ch_123" }
    }
  ]
}
```

- Name the player by your member ID with `player.externalRef` (and `partner` for doubles). The registration then uses that member's player. Until the member sync has seen them you get `MEMBER_NOT_FOUND`.
- In `upsert` mode, a row whose `externalRef` already names a registration updates its team name and payment fields. `"status": "withdrawn"` withdraws it, for example when a booking is cancelled or refunded.
- `results` has one entry per row with its `registrationId`. One bad row never stops the import.

### 4. Hold your courts

`GET /tournaments/$T/court-blocks` turns the published schedule into coarse blocks per court, padded and with your court IDs. Your calendar can hold those blocks instead of booking one reservation per match. Recompute them whenever a court, match or schedule event arrives.

### 5. Stay in sync with the change feed

Webhooks are not available yet. Poll the organization change feed instead. One call returns every change to the organization's tournaments, categories, courts, registrations, matches and schedule, deletes included, oldest first.

```bash
curl "$CM/orgs/$ORG/events?after=$CURSOR&limit=100" -H "Authorization: Bearer $KEY"
```

```json
{
  "items": [
    { "eventKey": "e_01J9ZK3", "type": "registration.updated", "entityType": "registration", "entityId": "01JD7QB5G6H7J8K9M0N1P2Q3R4", "tournamentId": "01JD7Q8R5W2X9K3M4N6P8S0T2V", "at": "2027-01-16T14:05:11Z" }
  ],
  "nextCursor": "eyJ0IjoiMjAyNy0wMS0xNiJ9"
}
```

- Store `nextCursor` and pass it as `after` next time. An empty page still returns a cursor to keep.
- An event names the record; read the record for its current state.
- The same change can arrive twice. Dedupe on `eventKey`.
- Events appear a few seconds after the change and are kept 30 days.

Poll every 15 to 60 seconds while an event runs, and every few minutes otherwise.

### Good practice

- Send an `Idempotency-Key` on every write and reuse it when you retry.
- Back off on `429` and `5xx` with exponential delay and jitter.
- Build with `dryRun` and the sandbox organization, never a club's live data.
