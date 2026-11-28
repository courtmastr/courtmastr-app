# CourtReserve connector design (#234)

Status: design, not built. The direction is **unconfirmed**: it rests on CourtReserve's public help centre, not on
a conversation with CourtReserve. Confirm with CourtReserve before building (questions at the end).

## 1. Direction: CourtMastr pulls from CourtReserve

What the public help centre says (fetched 2026-11-27, sources at the end):

- The club creates an API key (a username and password) in its own CourtReserve settings, with read or write
  roles per category. API access needs the Advance, Momentum or Enterprise plan.
- Each key is limited to 60 calls per minute.
- The API covers members and family accounts, reservations, events with registration lists, and transactions.
- No webhooks or partner push are mentioned.

So the connector is a CourtMastr-side worker that calls CourtReserve with the club's key. The inbound partner API
(PR 243: member sync, roster import, external IDs, change feed, court blocks) stays the generic surface for systems
that can push, and for middleware. The connector calls the same domain functions those routes use, so both paths
get the same rules (ARCH-01, ARCH-05, ARCH-07).

Assumption: CourtReserve will not build an outbound push into a tournament vendor. If it offers a partner
programme with push or webhooks, the worker below shrinks to a webhook receiver plus the same domain calls.

## 2. Components (serverless, pay per use)

| Piece | AWS | Notes |
|---|---|---|
| Connection | DynamoDB item `ORG#o / CONN#courtreserve` | Status (`connected`, `auth_failed`, `paused`), scope settings, cursors, last run, last error. The org admin sees it in the app. |
| Club credentials | DynamoDB item `ORG#o / CONNSECRET#courtreserve`, encrypted with one KMS key (envelope) | Not one Secrets Manager secret per club: a fixed monthly charge per secret breaks pay per use. Only the worker role can decrypt. Never returned by any route. |
| Schedule | EventBridge Scheduler, one schedule per connected org | Every 15 minutes while an event of the org has open registration or runs; hourly otherwise; paused when the connection fails auth. |
| Worker | Lambda `connector-courtreserve` | One org per invocation. Reserved concurrency keeps the 60 calls per minute per key: the worker paces its own calls (token bucket, about 50 per minute) and stops early, resuming from its cursor next run. |
| Write-back | Same worker | Court blocks (`GET /tournaments/{t}/court-blocks` logic) become CourtReserve reservations; the mapping of block id to reservation id lives on the Connection item. |

No new stream consumer (ADR-001 allows two). The worker reads CourtMastr changes from the org change feed
(`ORG#o#EVT`, ARCH-09) with its own cursor on the Connection item.

## 3. Sync loops

1. **Events and registrants (default).** Pull events changed since the cursor, then each event's registration list.
   Upsert the members those registrations name (the member sync rules: member ID is the key, email optional, family
   members get their own player, a shared player is never renamed). Then import the roster with `mode: upsert`, rows
   keyed by the registration ID and naming the player by member ID; a cancelled or refunded registration becomes
   `status: withdrawn`.
2. **Full member roster (org setting, off by default, owner decision 4).** The nightly member list through the member
   sync, in pages of 100.
3. **Court blocks (phase 2).** After a published schedule changes (`match.*`, `schedule.*` events), diff
   `court-blocks` against the stored mapping and create, move or cancel CourtReserve reservations.
4. **Results and payments back (phase 2).** Write match results and payment status back where CourtReserve accepts
   them (to confirm).

Each loop is idempotent: a crash mid-run repeats from the last committed cursor, and every write is an upsert keyed
by external IDs.

## 4. Mapping

| CourtReserve | CourtMastr | Key |
|---|---|---|
| Member (and family member) | Org member record, linked global player | `player` external ID `courtreserve:<memberId>` |
| Event | Tournament | `tournament` external ID |
| Event registration | Registration | `registration` external ID |
| Court | Catalogue court (`/orgs/{o}/courts`, #230); tournament courts reference it | `catalog_court` external ID, unique per org (a tournament court may also carry its own `court` ID) |
| Reservation | Court block | Mapping on the Connection item |
| Transaction | Registration payment | `payment.externalPaymentId` |

## 5. Decisions taken (owner can change)

- CourtMastr pulls; the connector is internal (ARCH-04, owner decision 2).
- Event registrants only by default; full roster is an org setting (owner decision 4).
- Court identity: court external IDs are unique per tournament (shipped). Org-level catalogue courts that tournament
  courts reference by `catalogCourtId` shipped with #230 (owner decision 6): the connector maps each CourtReserve court
  once as a `catalog_court` external ID, and court blocks fall back to the catalogue court's IDs.
- Credentials in one KMS-encrypted DynamoDB item per org, not Secrets Manager.

## 6. Questions for CourtReserve

1. Is there a partner programme with push or webhooks, or a change feed, so we need not poll?
2. Does a tournament vendor use the club's key, or a vendor key the club approves?
3. Are family members separate member IDs with their own names and birth dates?
4. Can the API create, move and cancel court reservations for an event block, and under which role?
5. Can results or payment status be written back?
6. Is 60 calls per minute per key, per club or per vendor? Is there a sandbox club for development?

## Sources

- https://intercom.help/courtreserve/en/articles/12771256-understanding-the-courtreserve-api
- https://intercom.help/courtreserve/en/articles/10414722-set-up-api-access-integration
- Developer docs referenced there, not read yet: https://api.courtreserve.com/apihelp/index
