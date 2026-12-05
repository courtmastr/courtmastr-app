# CourtMastr on AWS: DynamoDB single-table design

- **Status:** Proposed (step 2 of the GA migration plan)
- **Date:** 2026-11-26
- **Inputs:** `/mnt/project-files/courtmastr-ga/01-audit-report.md` (SEC-*, COR-*, ARCH-*, and the "Data model and backend inventory" section), `docs/architecture/ARCHITECTURE_DECISION_COST_EFFECTIVE.md`, `docs/api/API_AUDIT_AND_REFERENCE_2026-03-04.md`, `src/types/index.ts`, `functions/src/storage/firestore-adapter.ts`, `src/services/brackets-storage.ts`
- **Owner decision this follows:** a full move to AWS, strictly pay-per-use. The security P0s are fixed inside the migration, not hotfixed on Firebase. This design therefore has to make the SEC-* holes impossible to build, not just possible to avoid.

---

## 0. Ground rules

1. **One table per environment:** `courtmastr-<env>` (`dev`, `staging`, `prod`). Billing mode is `PAY_PER_REQUEST`, table class is Standard, and encryption uses the AWS-owned key. A customer-managed KMS key would add $1/month in fixed cost. PITR and deletion protection are on in prod.
2. **Clients never talk to DynamoDB.** Only Lambda handlers do, and only behind API Gateway routes from the OpenAPI spec. Every route declares `security` and an `x-courtmastr-authz` rule. There is no client-writable item of any kind, which removes the whole class of rules bugs behind SEC-01/02/10/11/12.
3. **Generic key attributes:** `PK`, `SK`, `GSI1PK`/`GSI1SK`, `GSI2PK`/`GSI2SK`, `GSI3PK`/`GSI3SK`. Every item also carries:
   - `type`: the entity name, used by stream filters and the ETL validator.
   - `ver`: a number, for optimistic concurrency.
   - `createdAt` and `updatedAt`: ISO-8601 UTC strings set by the Lambda. These replace `serverTimestamp()` (CP-006).
   - `expiresAt`: epoch seconds, on TTL'd items only.
4. **IDs are validated before they become keys.** Every path or body ID must match `^[A-Za-z0-9_-]{1,64}$`, and slugs must match `^[a-z0-9-]{1,64}$`. The OpenAPI schema `pattern` checks this, and the Lambda checks it again. `#` can never appear inside an ID, so a caller cannot reach another key prefix (SEC-08, SEC-13).
5. **Existing IDs are preserved exactly.** This covers Firestore doc IDs, registration IDs (`participant.name`), and bracket `id` values, whether numeric or string (AGENTS.md section 6).
6. **Tournament-bounded collections are read whole and filtered in Lambda.** Examples are a tournament's registrations, courts and bracket. Indexes exist only for cross-tournament or unbounded access. A tournament is small (hundreds to low thousands of items), and one Query plus an in-memory filter is cheaper than an index that every write pays for.
7. **PII never shares a key prefix with public-safe data.** A begins_with Query for public-safe items can never return contact data by accident (SEC-09).
8. **Public pages make no table reads.** They read precomputed JSON from S3 through CloudFront (section 8).

---

## 1. Entity map (Firestore to DynamoDB)

Notation: `t` = tournamentId, `c` = categoryId, `l` = levelId, `u` = internal userId, `p` = playerId, `r` = registrationId. `_` marks an empty scope segment.

**Scope token.** The bracket root is polymorphic: tournament, category or level (audit migration risk "Three-level polymorphic bracket root"). It is encoded as `S#<c|_>#<l|_>`. For example:
- `S#_#_` is the legacy tournament root.
- `S#c1#_` is category c1.
- `S#c1#L2` is level L2 under category c1.

| Firestore source | Entity (`type`) | PK | SK | GSI keys | Notes |
|---|---|---|---|---|---|
| `users/{uid}` | `User` | `USER#u` | `PROFILE` | GSI2: `USERS` / `<createdAt>#u` (admin list) | **No `role` attribute.** The only platform authority is the Cognito group `admin` (`platform:admin` in the spec), which only `PUT /users/{userId}/platform-role` (platform admin, audited) can change. There is no `organizer` group: organizer authority comes from org and tournament membership items (ADR-001 R3). `u` is the legacy Firebase uid, kept so that `createdBy`, `organizerIds` and `registeredBy` references survive. New users get a ULID. Cognito carries it as an immutable custom attribute `custom:uid`, which the app client cannot write, and a Pre Token Generation trigger copies it into the access token. Contact fields (`email`, `phone`) go in a separate item (next row). |
| `users/{uid}` (PII part) | `UserContact` | `USER#u` | `PII#CONTACT` | none | Readable only through `GET /users/me` and admin routes |
| (new) Cognito sub map | `CognitoLink` | `COGNITO#<sub>` | `LINK` | none | sub to u. Written by the Post Confirmation trigger (new users, and ETL-migrated profiles that sign in through Migrate User), or lazily by `POST /me` for a profile that has none. The `User` item keeps the reverse `cognitoSub` (server-internal, never serialized), which platform-role and deactivation commands need to reach the Cognito user |
| (new) Deleted account | `DeletedUser` | `DELETED#<u>` | `USER` | none | Written by `DELETE /me` (account deletion). Holds only `deletedAt`, no PII. `POST /me` refuses (403 ACCOUNT_DELETED) to rebuild this user id, for example after a Migrate User sign-in that brings back the legacy `custom:uid`. On deletion the `COGNITO#<sub>` link becomes a tombstone (`deletedAt`, no `userId`, TTL 7 days) so a still-valid access token cannot recreate the profile |
| `tournaments/{t}` | `Tournament` | `TOURN#t` | `META` | GSI1: `ORG#<orgId>` / `TOURN#<startDate>#t` (AP2); GSI2: `TSTATUS#<status>` / `<startDate>#t` (AP4) | `organizerIds[]` is **not** an authorization source any more, because membership items replace it (next row). `volunteerAccess` moves out of this item. `publicSnapshot` keeps only `{publishedAt, publishedBy, version}` |
| `tournaments/{t}.organizerIds[]` | `TournamentMember` | `TOURN#t` | `MEMBER#u` | GSI1: `USER#u` / `TOURN#<createdAt>#t` (AP3) | `role` is one of `organizer`, `scorekeeper` or `checkin`, plus `isOwner` (bool, organizers only; the creator gets `true`). Written only by the `/tournaments/{t}/members` routes or by the create-tournament transaction. Organizers may manage scorekeeper and checkin members; adding, changing or removing an organizer needs `isOwner`, org admin or platform admin, and the last organizer and last owner cannot be removed (SEC-02, SEC-06, SEC-07; ADR-001 R2) |
| `tournaments/{t}.slug` | `SlugClaim` | `TSLUG#<slug>` | `CLAIM` | none | Conditional put `attribute_not_exists(PK)` inside the create or rename transaction. Serves slug to id lookups for staff routes. Public pages resolve the slug through the S3 key instead |
| `tournaments/{t}.volunteerAccess.*` | `VolunteerSecret` | `TOURN#t` | `PRIVATE#VOL#<checkin\|scorekeeper>` | none | Holds `pinHash` (`scrypt$N$r$p$salt$hash` over HMAC-SHA256(pepper, pin), pepper from SSM), `pinRevision`, `enabled`, `pinSetAt`, `updatedBy` and `lockedUntil` (set by the `PIN` lockout, cleared only by a new PIN). There is no `pinCiphertext`: the owner chose hash-only with no reveal (O8). It has **no maskedPin**. The `PRIVATE#` prefix is never projected by any read route or by the projector (SEC-05) |
| (new) volunteer session | `VolunteerSession` | `TOURN#t` | `VSESS#<sessionId>` | none | `expiresAt` = `refreshableUntil` (issue + 12h) + 10 min, because a 2h token can be refreshed up to 12h and the item must outlive every refresh. Holds `{role, mode (staff\|kiosk), pinRevision, issuedAt, deviceLabel}` for revocation and the organizer's session list. The **token itself is never stored** (SEC-04). The token is an HMAC over `{t, role, mode, sessionId, pinRevision, exp}`. A `kiosk` session is accepted only by the `/kiosk/*` routes (SEC-08) |
| (new) partner credential (INT-01) | `PartnerCredential` | `ORG#o#PCRED` | `CRED#<credentialId>` | none | Listable metadata of one partner API key: `{name, scope (read\|write), status (active\|revoked), createdBy, rotatedAt, revokedAt, revokedBy, ver}`. **Never holds the secret or its hash.** A revoked item gets `expiresAt` = revoke + 400 days (TTL) |
| (new) partner credential secret (INT-01) | `PartnerCredentialSecret` | `PCRED#<credentialId>` | `SECRET` | none | `{orgId, scope, secretHash}` with `secretHash` = SHA-256 of the 32-byte secret of the key `cmk_<credentialId>.<secret>`. One consistent `GetItem` per partner request, never cached. Overwritten on rotate and deleted on revoke in the transaction that updates the metadata, so the old key answers 401 at once. Never returned by a route and never projected |
| (new) external ID claim (INT-03) | `ExternalRefClaim` | `ORG#o#XREF` | `<entityType>#<system>#<externalId>`; a court: `court#<t>#<system>#<externalId>` | none | `{orgId, system, externalId, entityType (tournament\|court\|registration\|player), entityId, tournamentId?, claimedAt}`; a `player` claim also keeps the org's member record `{firstName, lastName, skillLevel?}` (INT-05). One item per partner ID; unique per (org, entity type, system, external id), and per tournament for courts (a club's events reuse the same physical courts). Written in the record's create transaction with `attribute_not_exists`, or conditioned on the previous `entityId` when that record was deleted (stale claims are not cleaned up; lookups check the record exists). Lookup is one `GetItem`. A `player` claim names a global player (`GPLAYER#p`); the claim is org-private, so one org's member IDs and member names never show on the shared identity. A member sync changes `GPLAYER#p` names only when the profile's `sourceOrgId` is that org and no user claimed it |
| (new) external ID reverse (ARCH-05, ARCH-08) | `ExternalRefReverse` | `ORG#o#XREF` | `rev#<entityType>#<entityId>#<system>` | none | `{orgId, entityType, entityId, system, externalId, tournamentId?}`. Written in the same transaction as every claim with `attribute_not_exists OR externalId = :x`, so a record holds at most one ID per system in an org (two family members never share one player). `GET /orgs/{orgId}/external-refs?entityId=` is one Query on the `rev#<type>#<id>#` prefix; the claim list is a Query on `<type>#` |
| (new) org change feed (ARCH-09) | `OrgEvent` | `ORG#o#EVT` | `<at ISO>#<stream sequence, zero-padded>` | none | `{orgId, eventType (<entity>.<created\|updated\|deleted>), entityType, entityId, tournamentId, at, expiresAt}`, TTL 30 days. Written by the projector (BatchWriteItem, IAM limited to `ORG#*#EVT` leading keys) for Tournament, Category, Court, Registration, MatchState and TbdEntry changes of tournaments with an org. The key comes from the stream record, so a redelivered batch rewrites the same items. `GET /orgs/{orgId}/events` is one Query `SK BETWEEN after AND now-15s`, so a late stream record never lands behind a cursor |
| (new) org player index | `OrgPlayerIndex` | `ORG#o#PLAYERS` | `TOURN#t` | none | `{tournamentId, builtAt, generation, oversize?, entries: [{k, id, f, l, e, g?}]}`: one tournament's registered players (names only, no contact data) for `GET /orgs/{orgId}/players`, which reads the partition in one Query plus AP2, and for `GET /admin/org-players` (platform admin), which does the same for every org (GSI2 `ORGS`), 8 orgs at a time, in one request (paged up to 5000 rows, rate limited per caller). Written by the projector on every tournament rebuild, after the public files (PutItem, plus DeleteItem to drop an item whose rewrite failed, IAM limited to `ORG#*#PLAYERS` leading keys), conditional on `generation` (the rebuild's projection generation) so an older pass never overwrites a newer roster; a roster over 350 KB is stored as an `oversize` marker and that tournament is read live. The API backfills a missing item with `attribute_not_exists(PK)`, so it never overwrites a projector write |
| (new) partner usage (#232) | `PartnerUsage` | `PCRED#<credentialId>` | `USAGE#<YYYY-MM-DD>` | none | `{day, requests, throttled}` counters of one credential for one UTC day: `ADD` on every partner request (`throttled` when the per-credential quota answered 429). Best effort (a failed write is logged, never fails the request). TTL 400 days. Read by `getPartnerCredentialUsage` with one `Query` (`SK BETWEEN`) |
| `tournaments/{t}/categories/{c}` | `Category` | `TOURN#t` | `CAT#c` | none | Ordered by the `order` attribute in memory |
| `.../categories/{c}/levels/{l}` | `Level` | `TOURN#t` | `LEVEL#c#l` | none | |
| `.../level_assignments/{r}` | `LevelAssignment` | `TOURN#t` | `LVLASG#c#r` | none | |
| `.../level_generation/config` | `LevelGenConfig` | `TOURN#t` | `LVLCFG#c` | none | |
| `tournaments/{t}/courts/{courtId}` | `Court` | `VENUE#v` (slice 3; before transition 3a: `TOURN#t`) | `COURT#<courtId>` | none | Carries `venueId` (the tournament comes from the route; legacy `TOURN#t` items also carry `tournamentId`). Holds `status`, `currentMatch` (`{scope, matchId, bracketMatchId, tournamentId, holderName}`), `onDeck` (the called match, plus `calledAt`) and `ver`. A ref without `tournamentId` (written before slice 3) belongs to the tournament whose id is the venue id. A tournament view shows another holder's match as `in_use` with `heldBy`, and cannot release or replace it. Only `matches/floor.ts` writes `currentMatch` and `onDeck` (slice 2a) |
| (new, slice 2a) person claim | `PersonClaim` | `ORG#o` (`TOURN#t` for an org-less tournament) | `CLAIM#<personId>` | none | `{personId, matchId?, tournamentId?, scope?, bracketMatchId?, courtId?, courtName?, claimedAt?, lastFinishedAt?, lastMatchId?}`. One per person in the org, so a person is on or called to one court in any of its competitions. Taken with `attribute_not_exists(matchId)` (plus the rest condition on `lastFinishedAt`), released with `matchId = :m`; the item stays so the finish time survives for rest. Person = `globalPlayerId ?? tournamentPlayerId` |
| `tournaments/{t}/players/{p}` | `TournamentPlayer` | `TOURN#t` | `PLAYER#p` | none | Public-safe fields only: names, club, skill level |
| `tournaments/{t}/players/{p}` (PII part) | `TournamentPlayerContact` | `TOURN#t` | `PII#PLAYER#p` | none | `email` and `phone`. Organizer-only routes |
| `tournaments/{t}/registrations/{r}` | `Registration` | `TOURN#t` | `REG#r` | GSI2: `REGPENDING` / `<registeredAt>#t#r`, set only while `status=pending` (AP8, sparse) | `status` is forced to `pending` on public create (SEC-12). `participantPresence` and `dailyCheckIns` move to their own items (next rows) |
| registration player links | `RegLink` | `TOURN#t` | `REGLINK#r#p` | GSI1: `PLAYER#p` / `REG#<registeredAt>#t#r` (AP7) | One item per player in the registration, so a doubles entry has two. They are written in the same transaction as the registration. This replaces the collectionGroup queries on `playerId` and `partnerPlayerId` |
| `registrations.dailyCheckIns.{date}`, `participantPresence` | `Attendance` (slice 2a; was `CheckIn`) | `TOURN#t` | `ATT#<yyyy-mm-dd>#<personId>` | none | One item per person per day: `{personId, playerId, dateKey, disposition (present\|late\|standby\|absent), source, ver, updatedAt}`. A person checked in once is present in every division that day; a doubles entry is present when both are. Written with `attribute_not_exists(PK)` or `ver = :read`; leaving `present` also checks the person's `CLAIM#` has no `matchId`. The registration check-in routes are a view (version = the sum of its people's versions). Legacy `CHECKIN#<date>#r` items are converted to `ATT#` items and deleted by the transition (all days); nothing else reads them, and `services/migrate` writes `ATT#` items directly |
| (new, slice 2a) bib | `Bib`, `PersonBib` | `TOURN#t` | `BIB#<00000n>` and `PERSONBIB#<personId>` | none | One bib per person per tournament. Both created with `attribute_not_exists(PK)` in one transaction (two desks: one winner); change deletes the old `BIB#` with `personId = :p` and updates `PERSONBIB#` with `bib = :old`. Numbers 1 to 99999. The registration's `bibNumber` is a view of its first player's bib (`participantBibs` lists each player's); a legacy stored `bibNumber` is moved to the person and removed by the transition |
| (new, slice 2a) call notice | `CallNotice` | `TOURN#t` | `CALLNOTICE#<matchId>` | none | `{matchId, notifiedAt, expiresAt}` (TTL one day). A call notifies the match's linked users at most once per two minutes |
| (new, slice 3) venue | `Venue` | `VENUE#v` | `META` | none | `{id, orgId?, name, timezone?, address?, ver, courtsVer?}`. Owns the courts; `courtsVer` goes up with every court create and a court reorder conditions on it. Transition 3a gives each existing tournament a venue whose id is the tournament id |
| (new, slice 3) venue listing | `VenueListing` | `ORG#o` (org-less legacy tournaments: `TOURN#t`) | `VENUE#v` | none | `{venueId, name}` |
| (new, slice 3) venue use | `VenueUse` | `VENUE#v` | `USE#<t>` | none | `{venueId, tournamentId, holderName, status, plans?}`. `holderName` is never shown as written: readers name another holder only when it is a publicly visible tournament of the same org, by its current name, else "In use". `plans` counts schedule writes that planned a court here, so the venue switch can refuse a plan made after its read. The projector and broadcaster fan a venue court change out to every tournament listed here. `PUT /tournaments/{t}/venue` moves it (and `Tournament.venueId`) in one transaction, refused while a court of the old venue holds or has called the tournament's match, or a match is planned on one |
| (new, slice 3) venue-day ledger | `Ledger` | `VENUE#v` | `LEDGER#<YYYY-MM-DD>` | none | `{venueId, day, ver, windowsVer, slots, windows, updatedAt}`. The only authority for planned court, time, lock and publish at a venue on one local day (spec 03 section 4). `slots` maps matchId to `court\|start\|end\|flags\|category\|persons\|owner` (minutes from venue-local midnight; owner `t:<tournamentId>`, `l:<leagueId>` or `x:<slug>`). `windows` hold `{id, courtId, holder {kind, id, name}, start, end}`. Every save is conditioned on `ver` (or on the item not existing), so a racing command gets 409 STALE_WRITE. `GET /tournaments/{t}/venue-days/{day}` shows only that tournament's slots with people; every other owner's slot is a busy block, named only for a publicly visible tournament of the same org (otherwise "In use"). MatchState keeps a derived copy (`planVer`, `planDay`, planned fields, and `publishedStartAt/EndAt/CourtId` written only while the slot is published and cleared with the slot; `planVer` compares within one `planDay`), written after the commit and repaired by `reconcilePlanCopies`. `planClaim` on MatchState (`<day>@<version>`) names the day whose ledger last claimed the match; it is set with that ledger's save (generate: just before, at the version the save writes), never cleared, replaceable by another day once stale, and gates plan-copy sets. At most 500 windows and 1000 slots per day (`VENUE_DAY_FULL`) |
| (new, slice 3) transition 3a marker | `Transition` | `TOURN#t` | `TRANSITION#3a` | none | `{name, doneAt, movedCourts}`. Written in the transaction that moves the tournament's courts under its venue and sets `tournament.venueId`, the first time anything reads the courts |
| (new, slice 2a) transition marker | `Transition` | `TOURN#t` | `TRANSITION#2a` | none | `{name, doneAt}`. Written after the automatic attendance and bib transition ran once for the tournament |
| `tournaments/{t}/tbdSchedule/{id}` | `TbdEntry` | `TOURN#t` | `TBD#<id>` | none | |
| `tournaments/{t}/announcements/{id}` | `Announcement` | `TOURN#t` | `ANN#<id>` | none | Ordered by `order` in memory. Import only if production data exists (open question Q5) |
| `tournaments/{t}/activities/{id}` | `Activity` | `TOURN#t#LOG` | `ACT#<ts>#<id>` | GSI2: `ACTDAY#<yyyy-mm-dd>` / `<ts>#t#id` (admin "latest 10", AP14) | Written only by server handlers as a side effect of commands. There is no client create (SEC-12) |
| `tournaments/{t}/audit_logs/{id}` | `AuditEntry` | `TOURN#t#LOG` | `AUDIT#<ts>#<id>` | none | Written inside the command's transaction (COR-08) |
| (new) org audit | `AuditEntry` | `ORG#o#LOG` | `AUDIT#<ts>#<id>` | none | Org membership changes (`org_member_add`, `_update`, `_remove`, `_leave`), written in the membership transaction |
| (new) platform audit | `AuditEntry` | `PLATFORM#LOG` | `AUDIT#<ts>#<id>` | none | Platform role changes and user activation (`platform_role_change`, `user_update`). The Cognito group change and this entry cannot share a transaction: the group change goes first, so a failure between the two leaves a change without an audit entry (a known gap until the stream consumer reconciles directory changes) |
| `tournaments/{t}/alerts/{id}` | `Alert` | `TOURN#t#LOG` | `ALERT#<ts>#<id>` | none | |
| `{B}/match_scores/{m}/corrections/{id}` | `Correction` | `TOURN#t#LOG` | `CORR#<scope>#m#<ts>` | none | Immutable. Organizer-only read (SEC-15) |
| `{B}/stage\|group\|round\|match\|match_game\|participant/{id}` | `B_stage`, `B_group`, `B_round`, `B_match`, `B_match_game`, `B_participant` | `TOURN#t#BRKT` | `<scope>#<table>#<id>` | none | Section 4. `id` keeps its original JS type, plus `idType: 'n'\|'s'` |
| `{B}/match_scores/{m}` | `MatchState` | `TOURN#t#BRKT` | `<scope>#MS#m` | GSI2: `QUEUE#t` / `<queuePos:06d>#<queuedAt>#<scope>#m`, set only while `status=scheduled` and there is no court (AP10, sparse) | Operational state the UI trusts. Adds `ver`, `lastSeq`, `recentEvents` (the last 50 eventIds, one full score batch) and `scoringBy` |
| (new) API match reference | `MatchRef` | `TOURN#t#BRKT` | `MREF#<apiMatchId>` | none | Immutable `{scope, bracketMatchId}`. The spec addresses a match only by `{tournamentId, matchId}` with an opaque `matchId`, but brackets-manager ids repeat in every scope (category c1 and c2 both have match `0`). New matches get a ULID; migrated matches get a deterministic id (base64url of the first 16 bytes of SHA-256 over `t|scope|bracketId`), so a rerun of the ETL produces the same ids. Written in the same flush that inserts the bracket match. MatchState also stores `apiMatchId`, and Court `currentMatch`, Correction keys and public objects use `apiMatchId`. Lambdas cache the mapping without expiry, because it never changes |
| (new) bracket scope header | `BracketScope` | `TOURN#t#BRKT` | `<scope>#META` | none | Holds `ver` (bumped by every bracket mutation), `state` (`ready`, `generating` or `deleting`), `lock` (`{opId, leaseUntil, journal?}`) and `nextId` (a per-table numeric counter). `lock.journal` is the undo-journal marker of a bulk flush: `{opId, armed, chunks, prev}`, where `prev` is the header's `{existed, state, lock?}` before the lease (section 4.2) |
| (new) bulk-flush undo journal | `BracketJournal` | `TOURN#t#BRKT` | `JRNL#<scope>#<opId>#<seq:04d>` | none | One chunk of the undo journal of one bulk bracket flush (B-03): `entries` is a JSON array of `{key, before, after}`, `before` the item as the flush loaded it (or `null`: the key did not exist), `after` a SHA-256 fingerprint of the item the flush puts (or `null`: it deletes the key). Plus `scope`, `opId`, `seq`, `createdAt` and `expiresAt`. Chunks hold at most 300 KB of entries (item limit 400 KB). Outside the `<scope>#` prefix, so the scope load and every `S#` reader skip it. Written before the flush's first destructive batch, deleted right after its finalize (or after a recovery); TTL of 30 days as a backstop for a cleanup that died |
| `players/{p}` (global) | `GlobalPlayer` | `GPLAYER#p` | `PROFILE` | GSI3: `PDIR#<first letter of lastName, lower-case a-z or #>` / `<lastNameLower>#<firstNameLower>#p` (AP16) | Directory fields only: names, isVerified, identityStatus, mergedIntoPlayerId and userId |
| `players/{p}` (PII part) | `GlobalPlayerContact` | `GPLAYER#p` | `PII#CONTACT` | none | `email`, `emailNormalized` and `phone`. Owner or admin only |
| `players/{p}.stats` | `PlayerStats` | `GPLAYER#p` | `STATS` | none | Derived. It is recomputed from the contribution items (next row), never added to blindly (COR-12, COR-13) |
| (new) per-tournament contribution | `PlayerTournamentStats` | `GPLAYER#p` | `TSTAT#t` | none | Written with `attribute_not_exists(SK)`, so a rerun changes nothing. It also holds a compact match history for that tournament (AP11 across tournaments) |
| `playerEmailIndex/{email}` | `EmailClaim` | `EMAIL#<emailNormalized>` | `CLAIM` | none | Conditional put in the player create transaction. Server-only (SEC-10). The ETL **rebuilds it from player data** rather than copying it, because the index may already be poisoned |
| `organizations/{o}` | `Org` | `ORG#o` | `PROFILE` | GSI2: `ORGS` / `<createdAt>#o` | Serves `GET /orgs` (platform admin list, `superAdmin.ts` fetchAllOrgs and its `createdAt >=` filter). Without it the list is a table Scan. Sponsors, branding and suspension are attributes of this item. Holds `adminCount` (server-internal), moved with conditional `ADD` in every org-member transaction so the last org admin cannot be demoted or removed (409 `LAST_ORG_ADMIN`) |
| `organizations/{o}/members/{u}` | `OrgMember` | `ORG#o` | `MEMBER#u` | GSI1: `USER#u` / `ORG#o` (AP17) | `role` is `admin` or `organizer`. Org field updates are limited per role (SEC-15) |
| (new, spec 06 4.1) | `OrgInvite` | `ORGINVITE#<normalized email>` | `ORG#o` | GSI1: `ORGINVITES#o` / `<normalized email>` | Pending org membership for an email with no account. `inviteId` (random), `role`, `addedBy`, `addedByPlatformAdmin`, `createdAt`, `expiresAt` (epoch seconds, also the TTL; checked on claim because TTL deletes late). Claimed on `GET /me` or `POST /me` by the verified email claim, only while the inviter is still an org admin. At most 50 live per org. Never under `ORG#`, so the email shares no prefix with org data |
| `orgSlugIndex/{slug}` | `OrgSlugClaim` | `OSLUG#<slug>` | `CLAIM` | none | Rebuilt from org data, not copied (SEC-10) |
| `mergeRequests/{id}` | `MergeRequest` | `MERGEREQ#<id>` | `META` | GSI2: `MERGEREQ#<status>` / `<createdAt>#id` (AP19) | Lifecycle `pending` → `approved` → `executing` → `completed`, with each step a conditional update (COR-13). The reviewer must be a different user from the requester (SEC-07) |
| `players/{p}.userId` (reverse) | `UserPlayerLink` | `USER#u` | `PLAYER#p` | none | Written with `GlobalPlayer.userId` in one transaction by `POST /players/{p}/claim`, conditioned on `attribute_not_exists(userId)`. Serves `GET /me` (linked identity), `GET /me/registrations` (then AP7) and the `self` check on player routes without a GSI |
| `notifications/{id}` | `Notification` | `USER#u` | `NOTIF#<ts>#<id>` | none | TTL of 90 days, to be confirmed (Q7) |
| `bugReports/{id}` | `BugReport` | `BUG#<id>` | `META` | GSI2: `BUGS` / `<createdAt>#id` | Admin only |
| `reviews/{id}` | `Review` | `REVIEW#<id>` | `META` | GSI2: `REVIEW#<status>` / `<createdAt>#id` (AP18) | `isFeatured` and `tournamentId` are filtered in Lambda, since the volume is low |
| `pending_score_events/*` | none | none | none | none | **Not migrated.** The queue is replaced by a synchronous idempotent command (section 5.3). It must be drained before cutover |
| (new) long-running operation | `Operation` | `OP#<operationId>` | `META` | none | `{tournamentId?, createdBy u, kind, state, progress, result, error}`. TTL 7 days. `GET /tournaments/{t}/operations/{id}` checks that `tournamentId` equals the path; `GET /operations/{id}` checks `createdBy` (self) |
| (new) upload ticket | `Upload` | `UPLOAD#<uploadId>` | `META` | none | `{owner u, purpose, orgId?, tournamentId?, s3Key, contentType, maxBytes, state}`. TTL 24h while `pending`, removed once `complete` has rewritten the owning entity's URL. The presigned POST carries the size and content-type conditions |
| (new) platform counters | `PlatformCounters` | `PLATFORM` | `COUNTERS` | none | Org, tournament, user and player counts for `GET /admin/overview`, maintained with `ADD` by the stream consumer, so the super-admin dashboard never Scans |
| (new) projection generation | `ProjectionGeneration` | `PROJGEN#t` | `META` | none | `{generation}`: `ADD 1` (`ReturnValues: UPDATED_NEW`) by the projector at the start of every rebuild of tournament `t`. Every public object carries the generation, its scope (`T#t`) and the content hash of the rebuild that wrote it; a store never replaces a newer generation of the same scope (another scope, or none, is overwritten) and skips the PUT when the hash matches. IAM: `dynamodb:UpdateItem` limited to `PROJGEN#*` leading keys (reads use the existing table read grant) |
| (new) org projection generation | `ProjectionGeneration` | `PROJGEN#ORG#o` | `META` | none | `{generation}`: `ADD 1` by every tournament rebuild of org `o`, before its org reads; orders the org files (`public/o/*`, scope `ORG#o`), which every tournament of the org writes. Same IAM grant (`PROJGEN#*`) |
| (new, issue 261) open-list projection generation | `ProjectionGeneration` | `PROJGEN#OPEN` | `META` | none | `{generation}`: `ADD 1` by a rebuild whose batch held a Tournament change into, out of or within `registration`; orders `public/open-tournaments.json` (scope `OPEN`), built from AP4 (`TSTATUS#registration`) plus each org's slug and name. Same IAM grant (`PROJGEN#*`) |
| (new) idempotency record | `Idempotency` | `IDEMP#<principal>#<key>` | `IDEMP` | none | TTL is 72h (section 5.4) |
| (new) rate-limit counter | `RateCounter` | `RL#<bucket>#<subject>` | `W#<windowStart>` | none | TTL is window plus 1h (section 5.6) |
| (new) WebSocket connection | `WsConnection` | `WSCONN#<connectionId>` | `META` | none | TTL (section 7) |
| (new) WebSocket subscription | `WsSubscription` | `TOPIC#<topic>` | `CONN#<connectionId>` | none | TTL (section 7) |
| Cloud Storage `public-snapshots/*`, branding, bug screenshots | S3 objects | none | none | none | Section 8 and section 10. Uploads only through presigned URLs that an authorized Lambda issues (SEC-11) |

**Partitions per tournament**

| Partition | Holds | Rough size for 300 matches / 250 entries |
|---|---|---|
| `TOURN#t` | Workspace: META, members, categories, levels, courts, players, registrations and links, check-ins, TBD, announcements, private items | ~1,200 items, ~1 MB |
| `TOURN#t#BRKT` | All bracket tables for all scopes, plus MatchState and scope headers | ~1,800 items, ~1.5 MB |
| `TOURN#t#LOG` | Append-only feeds | Grows. Read only with `Limit` and newest first |

---

## 2. Global secondary indexes (3, the maximum allowed by this design)

| GSI | Keys | Projection | Serves | Why it earns its write cost |
|---|---|---|---|---|
| **GSI1: adjacency / inverse** | `GSI1PK`, `GSI1SK` | ALL | AP2 (`ORG#o` to tournaments by startDate), AP3 (`USER#u` to tournament memberships), AP17 (`USER#u` to org memberships), AP7 (`PLAYER#p` to registrations through RegLink) | These are many-to-many lookups from the other side of a relationship that Firestore handled with `array-contains` and collectionGroup queries. Without the index each one would be a table Scan. Writes are rare: membership, registration and tournament create or update |
| **GSI2: sparse status / queue** | `GSI2PK`, `GSI2SK` | ALL | AP10 court queue (`QUEUE#t`), AP4 (`TSTATUS#…`), AP8 (`REGPENDING`), AP18 (`REVIEW#…`), AP19 (`MERGEREQ#…`), admin lists (`USERS`, `BUGS`, `ORGS`), AP14 admin global feed (`ACTDAY#…`) | Each key exists only while the item is in that state (sparse). So a query returns just the work list: the ~20–60 queued matches, not 600 MatchState items. The queue is read on every completion and auto-assign. Reading only the queue costs ~1–2 RRU, against ~190 RRU for the full bracket partition |
| **GSI3: public-safe directory** | `GSI3PK`, `GSI3SK` | INCLUDE `firstName, lastName, isVerified, identityStatus, mergedIntoPlayerId, type` | AP16: global players sorted by (lastName, firstName), lookup by lastName, and prefix search for `/find` | `ORDER BY lastName, firstName` and prefix search over an unbounded global set cannot use a table Query. The INCLUDE projection means **the index physically cannot return email or phone**, which closes SEC-09 for the public player search. This replaces the audit's suggestion of OpenSearch Serverless, which has a fixed minimum OCU cost of hundreds of dollars a month and breaks the pay-per-use rule |

Notes:
- **What was left out.** There are no GSIs for "match on court X", for registrations by category, or for completed matches. Each is either an attribute on the Court item, or tournament-bounded and filtered in memory (rule 6).
- **GSI2 hot keys.** The global GSI2 keys (`USERS`, `ORGS`, `REGPENDING`, `BUGS`, `REVIEW#pending`) are low-write administrative lists, far below the 1,000 WCU per-partition limit. `ACTDAY#` is bucketed by day for the same reason.
- **Cost guardrail.** Set on-demand **maximum throughput** (`OnDemandThroughput.MaxReadRequestUnits` and `MaxWriteRequestUnits`) on the table and each GSI. Suggested values are 2,000 RRU/s and 500 WRU/s for prod. This caps the cost of a runaway bug or abuse without adding any fixed cost.

---

## 3. Access patterns

"Strong" means `ConsistentRead=true`, which is only possible on the base table. "In-mem" means filtered or sorted in Lambda after one Query.

| AP | Pattern (source) | Served by | Key condition | Notes |
|---|---|---|---|---|
| AP1a | Tournament by id | Table GetItem | `PK=TOURN#t, SK=META` | The public route returns the public schema only. No `PRIVATE#` or `PII#` items are ever read |
| AP1b | Tournament by slug (staff) | Table GetItem then GetItem | `TSLUG#slug/CLAIM` → `TOURN#t/META` | The public `/t/:slug` page reads `s3://…/public/t/<slug>/manifest.json` and never reads the table |
| AP2 | Tournaments by org, newest or by startDate | GSI1 Query | `GSI1PK=ORG#o`, `begins_with(GSI1SK,'TOURN#')`, `ScanIndexForward=false` | |
| AP3 | Tournaments where the user is staff | GSI1 Query | `GSI1PK=USER#u`, `begins_with(GSI1SK,'TOURN#')` | Replaces `organizerIds array-contains`. Returns role per tournament |
| AP4 | Tournaments by status | GSI2 Query | `GSI2PK=TSTATUS#active` (and so on) | The daily-reset use case is gone (CheckIn items) |
| AP5 | Full workspace load | Table Query | `PK=TOURN#t` with an SK filter in the application: every prefix except `PII#` and `PRIVATE#` | Paginates around 1 MB. Organizer routes may also Query `begins_with(SK,'PII#PLAYER#')` when contact data is needed |
| AP6 | Registrations by category, status IN (approved, checked_in), sorted by registeredAt | Table Query + in-mem | `PK=TOURN#t`, `begins_with(SK,'REG#')` | ≤ ~500 items, about 60 RRU eventually consistent. Bracket generation (server-only) uses a strong read |
| AP7 | Registrations by playerId or partnerPlayerId across tournaments | GSI1 Query | `GSI1PK=PLAYER#p`, `begins_with(GSI1SK,'REG#')` | One RegLink per player covers both fields |
| AP8 | Pending registrations across tournaments | GSI2 Query (admin); AP3 then per-tournament Query (organizer) | `GSI2PK=REGPENDING` | Organizers are never served from the global index, so they only see tournaments they are members of |
| AP9 | Load a bracket scope (all six tables) and equality filters on stage_id, group_id, round_id, opponent ids, name | Table Query, strong, + in-mem | `PK=TOURN#t#BRKT`, `begins_with(SK,'S#c#l#')` | Feeds the unit-of-work storage (section 4). A whole tournament (all scopes) is the same Query with prefix `S#` |
| AP10a | Court queue (scheduled, no court, ordered by queuePosition then queuedAt) | GSI2 Query | `GSI2PK=QUEUE#t` | Sparse. The key is removed in the same transaction that assigns a court |
| AP10b | Match currently on a court | Table GetItem | `VENUE#v/COURT#id` → `currentMatch` | Replaces `where currentMatchId==` |
| AP10c | Available courts | Table Query + in-mem | `PK=VENUE#v`, `begins_with(SK,'COURT#')` | ~20 items |
| AP10d | Completed matches in a scope (leaderboard) | Table Query + in-mem | `begins_with(SK,'S#c#l#MS#')` | |
| AP11 | Player match history | Live tournament: AP7 then a scope Query filtered on participant; completed tournaments: Table Query | `PK=GPLAYER#p`, `begins_with(SK,'TSTAT#')` | Each TSTAT item carries a compact list of that player's matches, written once at completion |
| AP12 | Live score fan-out | DynamoDB Streams → Lambda (event filter on `type IN (MatchState, Court, B_match)`) → Table Query on topic → `PostToConnection` | `PK=TOPIC#tournament/{t}` / `TOPIC#match/{t}/{m}` | Section 7 |
| AP13 | Volunteer score command, offline replay, idempotency | Table UpdateItem (point) or TransactWriteItems (completion) | `TOURN#t#BRKT / <scope>#MS#m` with `lastSeq` and status conditions | Section 5.3. No queue table, no trigger |
| AP14 | Activity, audit and alert feeds, newest first, optional equality filter | Table Query | `PK=TOURN#t#LOG`, `begins_with(SK,'ACT#'\|'AUDIT#'\|'ALERT#')`, `ScanIndexForward=false`, `Limit` + FilterExpression | The admin global "latest 10" uses GSI2 `ACTDAY#<today>`, falling back to yesterday |
| AP15 | Notifications by user, newest 50 | Table Query | `PK=USER#u`, `begins_with(SK,'NOTIF#')`, desc, `Limit=50` | |
| AP16a | Global players sorted by (lastName, firstName), paginated | GSI3 Query per letter | `GSI3PK=PDIR#a…z` | Admin list walks letters in order |
| AP16b | Player by emailNormalized | Table GetItem then GetItem | `EMAIL#e/CLAIM` → `GPLAYER#p/PROFILE` | Uniqueness by conditional put |
| AP16c | Player by lastName, or prefix search (`/find`) | GSI3 Query | `GSI3PK=PDIR#<letter>`, `begins_with(GSI3SK,'<prefix>')` | Public route `GET /public/players?prefix=` with a minimum of 2 characters, cached at CloudFront for 5 min, rate-limited |
| AP17a | Org by slug | Table GetItem then GetItem | `OSLUG#slug/CLAIM` → `ORG#o/PROFILE` | |
| AP17b | Org memberships of a user | GSI1 Query | `GSI1PK=USER#u`, `begins_with(GSI1SK,'ORG#')` | |
| AP18 | Reviews by status, newest, optional tournament or featured | GSI2 Query + filter | `GSI2PK=REVIEW#approved` | The public featured reviews list is also projected to S3 |
| AP19 | Merge requests pending | GSI2 Query | `GSI2PK=MERGEREQ#pending` | |
| AP20 | Score corrections per match, newest first | Table Query | `PK=TOURN#t#LOG`, `begins_with(SK,'CORR#<scope>#m#')`, desc | |
| AP21 | Self check-in name search | Table Query + in-mem | `PK=TOURN#t`, prefixes `REG#`, `PLAYER#`, `CAT#` | Requires a kiosk (`checkin`) token. Returns `{registrationId, displayName, categoryName}` only. Rate-limited. Lambda keeps a 30 s in-memory roster cache per tournament, so a busy kiosk does not re-read the partition for every keystroke |
| AP22 | Tournament completion stats | Stream filter `type=Tournament AND NEW status=completed` → Lambda | Claim: `UpdateItem TOURN#t/META SET statsState='processing' IF statsState IN (none)`. Then AP9 for all scopes, then Put `GPLAYER#p/TSTAT#t` with `attribute_not_exists`, then recompute `STATS` | Idempotent under stream retries (COR-12) |
| AP23 (new) | Authorize the caller for a tournament | Table GetItem (cached 60 s in Lambda memory) | `TOURN#t / MEMBER#u` | Platform admins bypass this through the Cognito group claim. Volunteers are authorized by the token plus `pinRevision` |
| AP24 (new) | Attendance for a day | Table Query | `PK=TOURN#t`, `begins_with(SK,'ATT#<date>#')` | Slice 2a (was `CHECKIN#`) |
| AP24b (slice 2a) | Person claims of a match's people | `BatchGetItem` | `ORG#o / CLAIM#p` per person | Consistent read before every floor command |
| AP24c (slice 2a) | Bib book | Table Query ×2 | `PK=TOURN#t`, prefixes `BIB#` and `PERSONBIB#` | Server-side next free number |
| AP25 (new) | Idempotency lookup | Inside the command transaction | `IDEMP#…` | Section 5.4 |
| AP26 (new) | Rate-limit check | Table UpdateItem `ADD n :1` with condition | `RL#…` | Section 5.6 |
| AP28 (new) | Resolve an API match id | Table GetItem (cached forever in Lambda memory) | `TOURN#t#BRKT / MREF#<apiMatchId>` → scope + bracket id | Every `/matches/{matchId}/*` route. Replaces the `?category=` query (CP-012) |
| AP29 (new) | All orgs (platform admin) | GSI2 Query | `GSI2PK=ORGS`, desc | |
| AP30 (new) | A user's player identity and registrations | Table Query then GSI1 | `PK=USER#u`, `begins_with(SK,'PLAYER#')`, then AP7 | `GET /me`, `GET /me/registrations` |
| AP31 (new) | Org players (`GET /orgs/{o}/players`) | AP2 then one `begins_with(SK,'PLAYER#')` Query per org tournament, merged in memory | | Cost grows with the org's tournament count (~1 RRU per 8 KB). Acceptable for an organizer screen; revisit with an `ORG#o / PLAYER#p` fan-out item if an org passes ~100 tournaments |
| AP27 (new) | Topic subscribers | Table Query | `PK=TOPIC#…` with FilterExpression `expiresAt > :now` | TTL deletes can lag by up to ~48h, hence the filter |

---

## 4. Bracket storage and the brackets-manager `CrudInterface` over DynamoDB

### 4.1 Item layout

```
PK = TOURN#t#BRKT
SK = S#<c|_>#<l|_>#META                         BracketScope header (ver, state, lock, nextId map)
SK = S#<c|_>#<l|_>#stage#<id>                   brackets-manager stage
SK = S#<c|_>#<l|_>#group#<id>
SK = S#<c|_>#<l|_>#round#<id>
SK = S#<c|_>#<l|_>#match#<id>                   numeric status 0-5 (internal only)
SK = S#<c|_>#<l|_>#match_game#<id>
SK = S#<c|_>#<l|_>#participant#<id>             name = registrationId (AGENTS.md section 6)
SK = S#<c|_>#<l|_>#MS#<matchId>                 MatchState (operational; string status authoritative for UI)
```

- Attributes are the brackets-manager record exactly, plus `type`, `ver`, `idType` and `scope`.
- Foreign keys (`stage_id`, `group_id`, `round_id`, `tournament_id`, `parent_id`, `opponentN.id`) are stored as **strings**, the same as `normalizeReferences` in both current adapters.
- `id` keeps its original JS type.
- `tournament_id` keeps its current meaning, which is the categoryId (bracket.ts:426).

### 4.2 `DynamoUnitOfWorkStorage implements CrudInterface`

A per-request query adapter would cost one Query per `select(filter)` call and break atomicity. brackets-manager makes dozens of these calls per operation. So the adapter uses **load, mutate in memory, flush once**:

1. **Load.** Run one strong-consistent Query `begins_with(SK, '<scope>#')` (AP9), with ~150–600 items per category. Build a map per table, keyed by `String(id)`, and record each item's `ver`. Also load `<scope>#META`.
2. **Serve brackets-manager calls from memory:**
   - `select(table)` returns every record in that table.
   - `select(table, id)` compares with `String(a) === String(b)`. Firestore today has a numeric `id` from the client adapter and a string `id` from the server adapter, plus `normalizeQueryValue` behaviour that differs between them (COR-03 notes). Comparing as strings makes both match.
   - `select(table, filter)` keeps records where every defined filter key matches, with the same string-normalized comparison for `id` and `*_id` keys.
   - `insert` allocates a new numeric id from `META.nextId[table]`, which is max(existing numeric ids)+1 computed at load. This is the client adapter's `seedCountersFromExisting` behaviour, and it keeps brackets-viewer happy with numeric ids. Migrated string ids are never renumbered.
   - `update(table, id|filter, value)` changes the record in memory and marks it dirty.
   - `delete(table, filter?)` marks records as deleted.
3. **Flush.** Turn the dirty set into write requests:
   - Updated record: `Put` with `ConditionExpression ver = :loadedVer`, then `ver+1`.
   - Inserted record: `Put` with `attribute_not_exists(SK)`.
   - Deleted record: `Delete` with a `ver` condition.
   - Always: an `Update` of `<scope>#META` with `ver = :loadedMetaVer`, then `SET ver = ver + 1`.

   The META condition **serializes all bracket mutations within one scope**. Two completions in the same category cannot interleave, because the second gets `TransactionCanceledException` / `ConditionalCheckFailed`, reloads, and retries up to 3 times with jitter. Completions in different categories never conflict.
4. **Two flush modes:**
   - **Transactional mode** (≤ 100 items, the normal case): the bracket writes are added to the command's TransactWriteItems alongside MatchState, Court, Audit and Idempotency items (section 5.1).
   - **Bulk mode** (generation, regeneration, delete, large corrections, and any flush whose caller items do not fit the transactional reserve):
     1. Build the finalize transaction first, then take a lease on META (`SET lock = :op, state = 'generating' IF ver = :loadedMetaVer AND (attribute_not_exists(lock) OR lock.leaseUntil < :now)`) in **one** transaction with `ConditionCheck`s of the finalize's own conditions (category version, court holder, idempotency record). A foreseeable finalize failure then aborts before anything is written.
     2. **Fence the MatchStates.** Every existing MatchState the flush overwrites or deletes gets `SET bulkLease = {opId, leaseUntil} IF ver = :loadedVer` (the stamp does not change `ver`). MatchStates are also written by direct commands outside the scope lock (points, start, court assignment, non-deciding game completion, score replacement, release, auto-assign, scheduling), so a failed fence means one of them moved the match after the load: the flush removes its fences, gives the lease back unchanged and retries the unit of work on fresh state (`TransactionConflictError`, `withScopeRetry`) instead of clobbering that write.
     3. **Write the undo journal (B-03).** The lease of step 1 already carries `lock.journal = {opId, armed: false, chunks: 0, prev}`. For every key the flush will put or delete, the original item (scope keys from the load; `MREF#` keys by one strong `BatchGetItem`) or an "absent" marker, plus a fingerprint of the item it will put, go into `BracketJournal` chunks (`BatchWriteItem`). Then `SET lock.journal.armed = true, lock.journal.chunks = :n IF lock.opId = :op`. A failure up to here wrote nothing destructive: the fences and the lease are given back.
     4. Write in `BatchWriteItem` chunks of 25. Keys are deterministic, so a retry of the same opId overwrites rather than duplicates. A batch `Put` replaces the MatchState and so clears its fence.
     5. Finalize META (`state='ready', ver+1, REMOVE lock IF lock.opId = :op`) together with the caller's items. Removing `lock` clears the journal marker in the same atomic step; the chunks are then deleted (best effort, TTL backstop).

     Nothing outside the journal is written before step 5: the batches only carry scope items and `MREF#` items, and the caller's items (category, court releases, audit, idempotency record) ride in the finalize transaction.

     **Recovery.** Every write command loads its scope with `BracketSession.loadForWrite`. When the scope is not `ready`, its lease has **expired** and the lease carries a journal, the command first rolls the dead flush back, then reloads and proceeds (no endpoint; reads are unchanged):
     - It classifies every journaled key against its current item: the original (the dead flush's own fence allowed), exactly the item the flush put (fingerprint), or the absence the flush's delete left. Anything else means a direct writer moved a match after the fence expired: the journal is **unrecoverable**, nothing is written and the scope stays `BRACKET_BUSY` (generation and deletion may still take the expired lease over, as before). A journal with missing chunks is unrecoverable too.
     - It claims the lease (`SET lock = {opId: <recoverer>, leaseUntil, journal} IF lock.opId = :deadOwner AND lock.leaseUntil < :now`), so two recoverers never interleave: the loser gets `TransactionConflictError` and retries on fresh state.
     - It puts back each original and deletes each key journaled as absent, each write conditioned on the exact state it classified (`ver = :seen` or `attribute_not_exists`). An unarmed journal (the flush died before step 4) only has its fences removed.
     - It restores the header to `prev` (`state` and `lock` as they were, or deletes a header the flush created) `IF lock.opId = :recoverer`. `ver` and `nextId` were never changed by the lease, so the scope is back at its pre-flush version. The chunks are then deleted.
     - A recovery that dies part way leaves a claim that expires like any lease; the next recovery classifies the already restored keys as "original" and converges on the same state.

     An expired lease **without** a journal (written before B-03) is left as it was: commands answer `BRACKET_BUSY`, and generation and deletion may take it over.

     Cost: the journal adds, per bulk flush, one `BatchGetItem` of the `MREF#` keys it deletes or creates, the chunk writes (≈ 1 WRU per KB of originals plus ~190 bytes per key), one `UpdateItem` to arm, and the chunk deletes (the same WRU again). Measured on the in-process table: 32-player generation 132 flush WRU + ~50 journal WRU; 32-qualifier elimination 100 + ~38; regenerating 32-player pools 418 + ~336; deleting 32-player pools 309 + ~402. At on-demand prices that is well under $0.001 per operation.

     Readers and commands refuse a scope whose `state != 'ready'` with 409 `BRACKET_BUSY`. Every direct MatchState writer ANDs `(attribute_not_exists(bulkLease) OR bulkLease.leaseUntil < :now)` to its own condition and refuses a fenced match with 409 `BRACKET_BUSY` (checked on the read, and on a failed condition by re-reading the item). The fence lives on the MatchState item itself, so the point hot path (5.3) stays one `UpdateItem`. A fence whose lease expired (a crashed flush) is inert; but a direct write on a journaled MatchState after that makes the dead flush's journal unrecoverable (see Recovery above), so that scope keeps answering `BRACKET_BUSY` until it is deleted or regenerated.

     `generateLevels` follows the same pattern for its level, assignment and config items: a `levelsLock` lease on the category is taken in one transaction with the finalize's conditions and "no level has a bracket" checks; level-bracket generation and deletion and category bracket writes refuse while it is live (409 `LEVELS_BUSY` / `CATEGORY_CHANGED`); the finalize removes it `IF levelsLock.opId = :op`. This is the "accept non-atomic stages" path from the audit's migration risks, made safe by the lease. A tournament-sized generation (~3,000 items) finishes in seconds inside one Lambda, so Step Functions is not needed. Express Step Functions (pay-per-use) remain an option if a single run ever exceeds ~10 minutes.
5. **Generation runs only on the server.** Client-side `useBracketGenerator`, `brackets-storage.ts` and `useAdvanceWinner` are retired, because DynamoDB is not client-writable (ARCH-02, ARCH-04). Generation calls `manager.create.stage(...)` against the UoW storage with an empty or partially loaded scope, then runs a bulk flush.

The in-memory store is plain TypeScript, about 200 lines. It needs **no new dependency**, though `brackets-memory-db` is already a devDependency and can serve as a reference.

### 4.3 Item-size and limit checks

| Limit | CourtMastr worst case | Status |
|---|---|---|
| 400 KB item | Largest item is MatchState with 5 games plus recentEvents, < 6 KB | OK |
| 1 MB per Query page | Whole-tournament bracket ~1.5 MB = 2 pages; a single scope < 500 KB | OK |
| 100 items / 4 MB per transaction | Completion ≈ 8–14 items (section 5.1) | OK. Corrections beyond 100 items switch to bulk mode under the scope lease |

---

## 5. Write paths: transactions, concurrency, idempotency, rate limits

### 5.1 Complete match + advance + release court: one `TransactWriteItems`

Routes: `POST /tournaments/{t}/matches/{m}/complete`, and `POST /tournaments/{t}/matches/{m}/games/complete` when the confirmed game decides the match. `m` is the opaque API match id; the scope comes from the `MREF#` item (AP28), never from a query parameter. The handler (port of `updateMatch.ts`) works in this order:

1. Run authz (`MEMBER#u` role in {organizer, scorekeeper}, or a volunteer scorekeeper token in `staff` mode).
2. Do the AP9 strong load.
3. Validate the game scores **on the server** against the category's scoring config (ARCH-03). The winner must be one of the two opponents (SEC-03, COR-14).
4. Run `manager.update.match(...)` in the UoW.
5. Send one transaction:

| # | Op | Key | Condition | Effect |
|---|---|---|---|---|
| 1 | Put | `IDEMP#<principal>#<Idempotency-Key>` | `attribute_not_exists(PK)` | Stores the response, status `COMPLETED`, TTL 72h |
| 2 | Update | `<scope>#MS#m` | `ver = :v AND #status IN (:ready, :in_progress) AND attribute_exists(PK)` | `status=completed\|walkover`, `winnerId`, `scores`, `completedAt`, `REMOVE courtId`, `ver+1` |
| 3 | Put | `<scope>#match#m` | `ver = :v` | brackets-manager result (status 4) |
| 4 | Put | `<scope>#match#<next>` | `ver = :v` | winner slot filled, status 2 when both slots are known |
| 5 | Put | `<scope>#match#<loserNext>` (double elimination only) | `ver = :v` | |
| 6 | Update or Put | `<scope>#MS#<next>` (and loserNext) | `ver = :v` or `attribute_not_exists` | `participant1Id`/`participant2Id` = registrationId (from `participant.name`), status `scheduled`, and `GSI2PK=QUEUE#t` added so the match joins the court queue |
| 7 | Put (×games) | `<scope>#match_game#<id>` | `attribute_not_exists` or `ver` | Only when child games are in use |
| 8 | Update | `VENUE#v / COURT#c` | `currentMatch.matchId = :m` | `status=available`, `REMOVE currentMatch`, `ver+1` |
| 9 | Update | `<scope>#META` | `ver = :bv` | `ver+1` |
| 10 | Put | `TOURN#t#LOG / AUDIT#<ts>#<id>` | none | Audit entry in the same commit (COR-08) |
| 11 | Put | `TOURN#t#LOG / ACT#<ts>#<id>` | none | Activity entry |

That is ≈ 10–14 items. Completion, advancement and court release now succeed or fail together, which fixes COR-03 and COR-04. On failure the client gets 409 (version conflict, after retries are exhausted) or 5xx, and never half-completed state.

Auto-assigning the next queued match to the freed court is a **separate** command, triggered by the client or by the stream consumer when `autoAssignEnabled` is set. This keeps the completion transaction small, and the assignment has its own conditions (5.2).

**Correction and reset** (`POST /matches/{m}/corrections`, `POST /matches/{m}/reset`) use the same UoW:
- Compute the affected downstream subtree from bracket links only. That means matches whose `opponentN.id` was filled from this match, in a later round of the same group. Never "every match the participant appears in" (COR-01).
- Refuse with 409 if any downstream MatchState is `in_progress` or `completed`.
- Write MatchState resets, bracket resets, court release and the Correction item in one transaction (COR-08, COR-09).

### 5.2 Court assignment, Call to Court and release (slice 2a)

Routes: `PUT /tournaments/{t}/matches/{m}/court-assignment`, `POST|PUT|DELETE /tournaments/{t}/courts/{c}/call`,
`POST /matches/{m}/start`. The domain floor rules decide on a consistent read (courts, the matches they hold, the
people's claims, today's attendance); `matches/floor.ts` turns the decision into one TransactWriteItems:

| Op | Key | Condition | Effect |
|---|---|---|---|
| Update | `COURT#c` | `currentMatch`/`onDeck` as read (`attribute_not_exists` or `.matchId = :m`), and not `maintenance` when taking it | `SET`/`REMOVE` only the field that changes, `ADD ver 1` |
| Update | `ORG#o / CLAIM#p` per person | `matchId` as read (`attribute_not_exists(matchId)` when taking), plus `lastFinishedAt <= :finishedBy` when a rest rule applies and was not overridden | `SET matchId, courtId, ...` or `REMOVE matchId, ...` and, on a played finish, `SET lastFinishedAt, lastMatchId` |
| ConditionCheck | `ATT#<day>#p` per person | `disposition = :present`, or `ver = :read` for an overridden person | Only when the tournament sets `requireCheckIn` |
| Put | `<scope>#MS#m` | `ver = :v` (and the bulk fence) | `courtId` / `calledCourtId` / `personIds`, queue keys |
| Put | Audit, activity, notifications (call), idempotency record | none | |

Floor items are written before the match, and none has a mapped error, so a lost race cancels the transaction and the
command retries on fresh state (six attempts, then `409 FLOOR_CHANGED`). Two assignments can no longer claim the same
court (COR-06), and a person can no longer be on two courts, even through the admin override. Completion releases
through the same function in its bracket transaction and promotes the on-deck match onto the court.

### 5.3 Point scoring and the volunteer offline outbox (replaces `pending_score_events`)

Route: `POST /tournaments/{t}/matches/{m}/points`. Body (spec `PointRequest`): `{ seq, gameNumber, side, delta: +1 | -1 }`. Header: `Idempotency-Key: <eventId>`. `If-Match` is optional here (ADR-001 R5). The scope is resolved from `MREF#m` (AP28).

The handler runs one `UpdateItem` on `<scope>#MS#m`:

```
SET scores[game].score{side} = scores[game].score{side} + :delta,
    lastSeq = :seq, recentEvents = list_append(...), ver = ver + 1, updatedAt = :now
CONDITION  attribute_exists(PK)
       AND #status IN (:ready, :in_progress)        -- a completed match is final (COR-02)
       AND lastSeq = :seqMinus1                      -- strict per-match order (COR-02)
       AND scores[game].score{side} + :delta >= 0    -- enforced by a pre-read value check
       AND (attribute_not_exists(bulkLease) OR bulkLease.leaseUntil < :now)   -- not fenced by a bulk flush (4.2)
RETURN ALL_NEW
```

- **Bulk bracket flush in progress:** a match fenced by a live bulk lease (section 4.2, bulk mode step 2) answers 409 `BRACKET_BUSY`, including a replay of an already applied event; the outbox retries with backoff. A point that lands before the fence makes the flush retry on fresh state, so it is never overwritten.

- The score is an atomic increment on the server, so nothing rewrites the whole array from stale client state (COR-05).
- **Duplicate replay** (`seq <= lastSeq` and `eventId` is in `recentEvents`): return 200 with the current state. No write happens and no separate idempotency item is needed. That saves a write per point.
- **Conflict** (`seq <= lastSeq` and a different `eventId`, for example after a scorer handover): return 409 with the current state and `lastSeq`. The client rebases its outbox.
- **Game and match completion rules** are checked on the server after the increment, but a point never closes a game. The response carries `gameCompletable`. The scorer confirms with `POST /matches/{m}/games/complete`, which keeps today's explicit "Complete game" step (`matches.ts` completeCurrentGame) and lets an undo happen before confirmation. That command is a single conditional UpdateItem when the match continues, and the section 5.1 transaction when the confirmed game decides the match.
- **Offline volunteer flow:** an IndexedDB outbox replays in `seq` order with backoff, and each event gets one HTTP ack. There is no per-event listener (COR-10).
- The token travels only in the `Authorization` header and is never stored (SEC-04).
- The HTTP API Lambda authorizer for volunteer tokens is cached for 300 s by token. It rejects bad tokens **before** any table access or handler billing (SEC-13).

### 5.4 Idempotency records

- **Key:** `IDEMP#<principal>#<Idempotency-Key>`, where principal is `u` or `vol:<sessionId>`. Scoping by principal means one caller cannot replay or probe another caller's keys.
- **Attributes:** `status` (`IN_PROGRESS` or `COMPLETED`), `requestHash` (SHA-256 of method, path and body), `response` (≤ 8 KB, truncated otherwise), `expiresAt` (now + 72h, long enough for an offline outbox over a tournament weekend).
- **Multi-item commands** (complete, correct, assign, register, check-in, merge, bug report): the record is item #1 **inside** the same TransactWriteItems, so command and record commit atomically.
- **Replay with the same hash:** if the transaction is cancelled with `ConditionalCheckFailed` on item #1, read the record and return the stored response.
- **Replay with a different hash:** return 422 `IDEMPOTENCY_KEY_REUSED`.
- **Long-running bulk operations** (generate bracket): write `IN_PROGRESS` first, using the Powertools-for-AWS-Lambda idempotency utility with this table and these key names, then set `COMPLETED` at finalize.

### 5.5 Optimistic concurrency

- Every mutable item has `ver`. GET responses return `ETag: "<ver>"`.
- Edits from the editor UIs (settings, category, registration, org) send `If-Match`. The handler uses `ConditionExpression ver = :ifMatch` and returns 412 on mismatch. This replaces the "rebuild from stale local state and overwrite" pattern behind COR-05 and COR-07.
- Server-internal commands read `ver` themselves and condition on it.

### 5.6 Rate limits and abuse controls (pay-per-use, no fixed-cost WAF)

API Gateway **HTTP APIs cannot attach AWS WAF directly**, and WAF has fixed monthly charges ($5 per web ACL plus $1 per rule). The default is therefore:

1. **HTTP API stage and route throttling.** For example, 20 req/s burst 40 on `POST /volunteer-sessions`, `/self-check-ins`, `/bug-reports` and `/reviews`. This is free.
2. **DynamoDB fixed-window counters:**
   ```
   UpdateItem RL#<bucket>#<subject> / W#<windowStart>
   ADD n :1  SET expiresAt = :windowEnd+3600
   CONDITION attribute_not_exists(n) OR n < :limit
   ```

| Bucket | Subject | Limit | Lockout |
|---|---|---|---|
| `PINIPT` | `<ip-hash>#t#<role>` | 5 failures per 15 min | |
| `PINIP` | source IP (hashed), all tournaments | 10 failures per 15 min | |
| `PIN` | `t#<role>#r<pinRevision>` (per tournament role and PIN revision, so a new PIN starts a fresh count) | 20 failures per 15 min | Then that tournament role's PIN is locked for 15 min and organizers get an alert. The same numbers are in the spec's `issueVolunteerSession` notes |
| `PINQR` | same subject as `PIN` | 10 failures per 15 min | Replaces `PIN` for a scorekeeper exchange that carries the tournament's valid court QR code (`linkCode`). That exchange also passes the role lock, so failures on the public form cannot lock out scorekeepers at the courts. Filling `PINQR` locks the role like `PIN` does. Residual risk: someone holding a photo of a court QR code can fill `PINQR` and block the QR path for the rest of the window; a new PIN clears it |
| `SELFCHK` | `t#<ip-hash>` | 60 per min | |
| `BUG` | `u` or ip-hash | 5 per hour | |
| `REVIEW` | `u` or ip-hash | 3 per hour | |
| `SCORE` | `vol:<sessionId>` or `u` | 240 per min (spec `scorePoint`) | |
| `WSTICKET` | public live ticket id | 2 open connections | Only if public WebSocket tickets are enabled (Q1) |

PINs also become at least 6 digits (SEC-05). The PIN buckets count failures only (spec `x-courtmastr-rate-limit.counts: failures`), are checked before the PIN is compared, and every failure (wrong PIN, unknown tournament, disabled role) is the same 401 `INVALID_PIN`; a full bucket or an active `lockedUntil` is 429 `PIN_LOCKED` with `Retry-After`. The lockout also writes a `critical` `Alert` and a `volunteer_pin_lockout` audit entry.

If the owner accepts a small fixed cost (Q9), put CloudFront plus WAF rate-based rules in front of the API.

---

## 6. Hot-partition analysis (live tournament)

**Scenario:** 300 matches over 2 days of about 10 h, 20 courts, 5 concurrent scorers (plus ~5 organizers), 500 public viewers, about 80 rallies per match (best of 3 to 21).

| Partition / key | Peak load | Calculation | Per-partition ceiling | Headroom |
|---|---|---|---|---|
| `TOURN#t#BRKT` writes | ~1.7 point updates/s (20 courts, one rally every ~12 s) × 2 WRU (≤ 2 KB item) ≈ **3.4 WRU/s**. Completions: worst burst ~1/min × ~13 items × 2 (transactional) ≈ 0.5 WRU/s | ~4 WRU/s | 1,000 WCU/s | ~250× |
| `TOURN#t#BRKT` reads | UoW strong loads on completion (~40 RRU each, ~1/min). Projector BatchGet of live matches (~20 RRU every 5 s) | ~5 RRU/s | 3,000 RCU/s | ~600× |
| `TOURN#t` reads | Staff workspace loads (~250 RRU strong, a few per minute), membership GetItems (cached), kiosk roster (cached 30 s) | ~10 RRU/s | 3,000 RCU/s | ~300× |
| `TOPIC#tournament/{t}` reads | One topic Query per coalesced broadcast. 50 staff connections ≈ 1 RRU; 500 if public uses WebSocket ≈ 7 RRU; at most 1 broadcast/s per topic | ≤ 7 RRU/s | 3,000 RCU/s | > 400× |
| `TOPIC#…` writes | A reconnect storm (500 viewers at the 2 h connection limit) is 500 Puts spread over minutes | < 50 WRU/s burst | 1,000 WCU/s | OK |
| GSI2 `QUEUE#t` | Changes only on assignment or completion | < 1 WRU/s | 1,000 | OK |

**Why on-demand is fine:**
- Peak is under ~50 request units per second against a new on-demand table's initial capacity of 4,000 WRU / 12,000 RRU.
- Adaptive capacity isolates any one hot key well before the per-partition ceilings.
- There is nothing to provision for the 99% of the month when the table is idle. Provisioned mode would charge for that idle time, which breaks the pay-per-use rule.

**What would break it.** The one real risk is letting 500 public viewers read the table. For example, polling a `GET /public/tournaments/{t}` that does an AP5 Query every 10 s: 50 req/s × ~128 RRU = **~6,400 RRU/s on one partition**. That exceeds the 3,000 RCU per-partition ceiling and throttles staff writes in the same tournament. It would also cost ~$0.80/hour. Section 8 exists to prevent this. **Public traffic never reaches DynamoDB.**

---

## 7. WebSocket connection and subscription items

API Gateway WebSocket API with routes `$connect`, `$disconnect`, `subscribe`, `unsubscribe` and `ping`.

**`$connect`** validates one of:
- a Cognito JWT in the `Sec-WebSocket-Protocol` header or query string, checked by the Lambda authorizer; or
- a volunteer token; or
- for public topics only, no token.

It then writes:
```
PK = WSCONN#<connectionId>   SK = META
     principal, kind (staff|volunteer|public), topics (string set),
     connectedAt, expiresAt = connectedAt + 2h10m      (API GW hard limit is 2h)
```

**`subscribe {topic}`** authorizes the topic:
- Channel names follow the spec (ADR-001 R8): `tournament/{t}` and `match/{t}/{m}`. Topic keys are `TOPIC#tournament/{t}` and `TOPIC#match/{t}/{m}`. A court display subscribes to `tournament/{t}` and filters by court.
- Both need membership or a staff-mode volunteer token. A public ticket (off by default, Q1) receives public projections only.
- A connection can hold at most 10 topics.

It then writes, in one TransactWriteItems:
```
PK = TOPIC#<topic>           SK = CONN#<connectionId>
     expiresAt = connection expiresAt
```
and adds the topic to `WSCONN.topics`.

**`$disconnect`** deletes the WSCONN item and each TOPIC item listed in `topics`.

**Broadcaster:**
- It runs as a DynamoDB Streams consumer (NEW_AND_OLD_IMAGES) with Lambda event filtering (`type IN [MatchState, Court, B_match]`), which is free and reduces invocations. Batch window is 1 s, and the source key is `TOURN#t#BRKT` or `TOURN#t`.
- Per tournament in the batch, it coalesces to the **latest image per item**, builds one delta message (MatchState public projection, never PII), queries `TOPIC#tournament/{t}` (and `TOPIC#match/{t}/{m}` for changed matches), and posts in parallel with concurrency 50.
- On `GoneException` (410) it deletes the stale items.
- TTL is a backstop for missed `$disconnect` events. Because TTL deletion can lag, subscriber queries filter on `expiresAt > :now`.

**Topic plan:**

| Topic | Audience | Rate |
|---|---|---|
| `tournament/{t}` | Staff consoles (match control, court board), court displays (filter by court) | Every MatchState or Court change, coalesced to at most 1 per second |
| `match/{t}/{m}` | Scorer or OBS-style single-match view | Per change |
| `tournament/{t}` with a public ticket | Public viewers (only if Q1 picks WebSocket); public projection only | Coalesced to at most 1 per 2 s |

By default the public page polls the CloudFront `live.json` instead (section 8).

The client-side `RealtimeClient` (ARCH-01) reconnects with backoff, resubscribes, and after each reconnect fetches a REST snapshot so no updates are missed. It replaces the ~30 `onSnapshot` listeners. Only scores, courts and the queue are realtime. Everything else is REST plus refetch on navigation.

---

## 8. Public read models: S3 + CloudFront, not table reads

A **projector Lambda** writes PII-free JSON to a private S3 bucket that CloudFront serves through Origin Access Control. Only the projector's IAM role may `s3:PutObject` under `public/*`. Organizers have no write path at all (SEC-11).

The projector runs on these triggers:
- DynamoDB Streams, filtered to `type IN (Tournament, Category, Court, MatchState, B_match, TbdEntry, Announcement)` and to tournaments with `publicVisibility=true`. The batching window is 5 s, so live updates are coalesced.
- `POST /tournaments/{t}/publish`, the organizer's "push to public" button, which keeps today's explicit publish model.

| Object | Content | Rebuilt when | Cache-Control |
|---|---|---|---|
| `public/t/<slug>/manifest.json` | `{tournamentId, version, files: {…hashed names}, liveUrl}` | Any rebuild | `max-age=5, s-maxage=5, stale-while-revalidate=30` |
| `public/t/<slug>/v/<hash>/tournament.json` | Meta, categories, branding URLs (the `TournamentSnapshot` shape, types/index.ts:126) | Meta or category change | `max-age=31536000, immutable` |
| `public/t/<slug>/v/<hash>/schedule.json` | Every `MatchSnapshot` | Assignment, completion or schedule publish | immutable |
| `public/t/<slug>/v/<hash>/bracket-<c>[-<l>].json` | Rounds and pools for that scope | Completion in that scope | immutable |
| `public/t/<slug>/v/<hash>/standings-<c>.json` | `PlayerStanding[]` | Completion in that scope | immutable |
| `public/t/<slug>/live.json` | Courts plus in-progress matches with current scores (~3–5 KB gzip) | Each coalesced point batch | `max-age=3, s-maxage=3` |
| `public/o/<orgSlug>.json` | Public org page and its tournaments | Org or tournament change | `max-age=60` |
| `public/reviews/featured.json` | Approved featured reviews | Moderation | `max-age=300` |
| `public/t/<slug>/{tournament,snapshot,schedule,courts,participants,champions,announcements}.json`, `bracket-<c>[-<l>].json`, `standings-<c>[-<l>].json` | Stable-name copies of the same content, one per spec `/public/*` GET route (`x-courtmastr-cache.objectKey`). A CloudFront Function rewrites `/v1/public/tournaments/{slug}/…` to these keys and drops the query string | Same triggers as the versioned files | `max-age` from the spec (15–300 s) |
| `public/t/<slug>/m/<apiMatchId>.json` | One `PublicMatch` (OBS score bug, `/overlay/*/court`). Written only for matches whose MatchState changed in the batch | Each coalesced batch | `max-age=3` |
| `public/t/<slug>/p/<registrationId>.json` | One participant's public schedule | Full rebuilds only | `max-age=15` |
| `public/tid/<tournamentId>.json` | `{slug}`. Lets legacy id-based URLs (`/tournaments/:id/schedule`, `/overlay/:id/*`, `/obs/:id/*`, printed QR codes) find the slug-keyed objects | Tournament create, slug change | `max-age=300` |
| `public/o/<orgSlug>/tournaments-<when>.json` | Public org tournament lists | Org or tournament change | `max-age=120` |

**Rules:**
- **Build from allow-list serializers** generated from the OpenAPI `Public*` schemas (`additionalProperties: false`). The projector never spreads raw items. It never Queries the `PII#` or `PRIVATE#` prefixes, and its IAM policy denies them using `dynamodb:LeadingKeys` and `dynamodb:Attributes` conditions where possible. Players appear as display names only (SEC-09).
- **Cheap incremental rebuilds.** `live.json` needs about 20 Court plus about 20 MatchState GetItems (~20 RRU, eventually consistent). A full rebuild reads both tournament partitions (~2.5 MB, ~320 RRU eventually consistent) and runs only on publish, completion or meta changes.
- **Public pages make zero API and zero DynamoDB calls.** The `/t/:slug` composable (`usePublicSnapshot`) changes only its base URL. Public schedule, bracket and Hall-of-Champions views move to these files, which removes the live admin-grade listeners on public pages (ARCH-08).

---

## 9. Security findings designed out at the data layer

| Finding | How the model makes it impossible |
|---|---|
| SEC-01 self-granted admin | There is no `role` attribute on any client-reachable item. The only role is the Cognito group `admin`, changed only by `PUT /users/{userId}/platform-role` (platform admin, audited). The `POST /users/me` schema has no `role` field |
| SEC-02 tournament takeover | Authority comes from `TOURN#t/MEMBER#u`, written only by owner-only member routes. Tournament PATCH cannot touch members, slug or volunteer data, because they are different items |
| SEC-03 / COR-14 advanceWinner | There is no advance endpoint. Advancement exists only inside the completion transaction, after authz and winner validation |
| SEC-04 public session tokens | Tokens are never persisted. The VSESS item holds only a session id and revision |
| SEC-05 PIN brute force | `PRIVATE#VOL#*` holds a hash and no mask, is never projected, has a minimum of 6 digits, and is protected by RL counters and a lockout |
| SEC-06 / SEC-07 global scope | Every tournament route checks the `MEMBER#u` role. The shared `authorizeTournament(u, t, minRole)` middleware is driven by `x-courtmastr-authz` |
| SEC-08 self check-in | Requires a kiosk token, has an RL bucket, returns minimal fields, and builds keys only from validated IDs |
| SEC-09 PII | `PII#` items are separate. The GSI3 INCLUDE projection excludes them. Public schemas are allow-lists |
| SEC-10 index hijack | `EMAIL#`, `OSLUG#` and `TSLUG#` claim items are server-only conditional puts in the owning transaction |
| SEC-11 snapshot defacement | S3 `public/*` is writable only by the projector role |
| SEC-12 forged records | `status` is server-assigned. Activities and audit entries are server-written |
| SEC-13 queue spam / path injection | The authorizer rejects bad tokens before the handler runs. Keys are built from validated IDs, and the scope must exist (`attribute_exists`) |
| SEC-14 / SEC-15 | RL buckets. Field allow-lists per OrgMember role. Correction history is organizer-only |

Least-privilege IAM per function group:
- API handlers get read and write on the table.
- The projector gets read on the table and write on `public/*` only.
- The broadcaster gets Query and Delete on `TOPIC#*` and `WSCONN#*` only, plus `execute-api:ManageConnections`.
- The stats job gets read on the table and write on `GPLAYER#*`.

---

## 10. Firestore to DynamoDB migration

### 10.1 Mapping rules

| Source shape | Target |
|---|---|
| Firestore `Timestamp` | ISO-8601 UTC string with milliseconds (sortable in SK). `null` or a missing serverTimestamp becomes an absent attribute |
| Doc IDs | Copied verbatim into keys. The ETL rejects any ID failing `^[A-Za-z0-9_-]{1,64}$` and reports it, rather than silently re-keying |
| Bracket `id` and `*_id` | `id` keeps its type, with `idType` recorded. Foreign keys become strings. `participant.name` is unchanged |
| Three bracket roots | All three are walked (`tournaments/{t}`, `/categories/{c}`, `/categories/{c}/levels/{l}`) and mapped to scopes `S#_#_`, `S#c#_` and `S#c#l`. The legacy tournament-root `match_scores` written by `generateSchedule` (scheduling.ts:105-110) are **merged into the category scope** when a category-scoped bracket match with the same id and `categoryId` exists. Otherwise they stay under `S#_#_` and are flagged in the report (Q6) |
| `users.role` | **Not trusted** (SEC-01 may have produced self-made admins). The ETL emits a report of every `admin` and `organizer`. The owner approves the list. Approved admins get the `admin` Cognito group. Organizers get no group; they keep their `MEMBER#` items from `organizerIds`, and the owner decides which org memberships they get, because creating a tournament needs org membership. Global `scorekeeper` users get no tournament access automatically (Q2) |
| `tournaments.organizerIds[]` + `createdBy` | `MEMBER#u` items with role `organizer`. `createdBy` also gets `isOwner=true`. Because SEC-02 let any organizer add themselves to `organizerIds`, the ETL reports every organizer who is not `createdBy` for owner review |
| `volunteerAccess` | The ETL decrypts each PIN with the existing `VOLUNTEER_PIN_SECRET` (copied as-is into an SSM SecureString), then writes `pinHash`, and `pinCiphertext` too if Q4 keeps reveal. `maskedPin` is dropped. `pinRevision` is bumped, so every old token dies |
| `registrations.dailyCheckIns` / `participantPresence` | `CHECKIN#<date>#r` items. The registration keeps `status`, `isCheckedIn` and `checkedInAt` |
| `players` / `tournaments/{t}/players` with email and phone | Split into a public item and a `PII#` item |
| `playerEmailIndex`, `orgSlugIndex`, `tournaments.slug` | **Rebuilt** from source entities. Collisions are reported and must be resolved by the owner before import |
| `players.stats` | Copied once into `STATS` as a legacy baseline (`source: 'legacy'`). Future tournaments add `TSTAT#` contributions, and recompute is baseline plus the sum of contributions |
| `pending_score_events` | Must be empty at freeze. Not migrated |
| `tournaments.slug` missing (it is optional in `src/types/index.ts`) | The ETL generates a slug from the name plus a short suffix, claims `TSLUG#`, and writes `public/tid/<t>.json`. Public routes are slug-keyed, so a tournament without a slug would have no public page |
| `tournaments.orgId` missing (optional today) | Imported org-less: no GSI1 `ORG#` keys, reachable only through `MEMBER#` items. New tournaments must name an org (spec `TournamentCreate`). Owner decides whether to attach legacy org-less tournaments to an org |
| Volunteer PINs shorter than 6 digits (`PIN_PATTERN` allows 4 today) | Cannot satisfy the new 6–8 digit rule. The ETL imports that role as `enabled=false` and reports it, so the organizer sets a new PIN before the next event |
| Category top-level `gamesPerMatch`, `pointsToWin`, `mustWinBy`, `maxPoints` (legacy fields still read by `src/features/scoring/utils/validation.ts`) | Folded into `scoringConfig` when `scoringConfig` is absent, so the server-side rules see one source |
| Bracket matches | Each gets a `MREF#` item and `apiMatchId` (deterministic, see section 1). Old SPA links carrying `?category=` are redirected by the new SPA after a `GET /tournaments/{t}/matches?categoryId=&levelId=` lookup |
| `audit_logs`, `alerts`, `announcements` | Migrated only if any exist (they are default-denied by the rules today, Q5) |
| Storage objects | Branding goes to `s3://…/assets/…` and bug screenshots to a private prefix. `tournamentLogo.url`, sponsor `logoUrl` and org logo and banner URLs are rewritten to CloudFront URLs. `public-snapshots/*` is **not copied**, because the projector regenerates it |

### 10.2 Procedure (rehearsed in staging with a prod snapshot first)

1. **Prepare.** Create the Cognito pool, the SSM parameters (PIN secret copied as-is, a new session secret, a new pepper) and the S3 buckets. Do not create the table yet: `ImportTable` creates it.
2. **Freeze.** Pick a window with no tournament live. Put the app in maintenance mode by changing the Firestore rules to read-only for that window. This needs explicit owner approval, because AGENTS.md section 4 forbids rule changes otherwise. Wait until `pending_score_events` is empty.
3. **Extract.** A Node 22 ETL script (`scripts/migrate/firestore-to-dynamo.ts`, proposed) uses `firebase-admin` to page every collection and the bracket roots. It writes raw NDJSON to a local or S3 staging area. `gcloud firestore export` is not used, because its LevelDB format would need a second converter.
4. **Transform and validate.** The ETL applies 10.1 and emits DynamoDB-JSON NDJSON (`{"Item": {...}}`), gzipped, in `s3://courtmastr-migration/<runId>/items/`. Blocking checks:
   - item counts per entity against source counts;
   - every MatchState has a bracket match in the same scope;
   - every `participant.name` resolves to a `REG#`;
   - every RegLink points to an existing player;
   - every registration's category exists;
   - no claim collisions;
   - no ID pattern failures;
   - no PII attribute on any public-prefix item.
5. **Import.** Run `aws dynamodb import-table` with `InputFormat=DYNAMODB_JSON`, `InputCompressionType=GZIP`, the full key schema, the 3 GSIs and `BillingMode=PAY_PER_REQUEST`. The table is named `courtmastr-prod`, or `courtmastr-prod-<runId>` with the Lambdas pointed at it by configuration, so a rerun gets a clean table. Afterwards, enable Streams, TTL (`expiresAt`), PITR and deletion protection. Import cannot enable Streams at creation, and the projector is triggered by Streams, so Streams has to come after.
6. **Post-import jobs.** Run the projector for every `publicVisibility` tournament. This populates S3 and checks that every public page renders. Then run a verification script that compares source and target counts, plus sample deep equality, by entity.
7. **Users.** The Cognito **Migrate User Lambda trigger** handles lazy migration at first sign-in. It verifies the password against Firebase Auth (`signInWithPassword` REST) and returns the user with `custom:uid = <firebase uid>`, so the password is kept. Social or federated users and users who never return can use an optional bulk CSV import with a forced reset. The `COGNITO#<sub>` link is written by the trigger.
8. **Storage copy.** Copy objects with `gcloud storage rsync` to a staging host and `aws s3 sync`, or with AWS DataSync from Google Cloud Storage.
9. **Cutover.** Deploy the SPA to S3 and CloudFront, switch DNS, and smoke-test (login, create tournament, score a match on staging data, public page). Keep the Firebase project **read-only for 30 days** as the rollback source. Rollback means DNS back to Firebase hosting while it is still frozen. There is no dual-write, because a single cutover keeps the design simple and nothing is written to Firebase after the freeze.
10. **Rerun safety.** Every step is deterministic, with the same keys every run. A failed run is discarded by deleting the imported table. It never patches partial data.

`ImportTable` only creates new tables. Any later corrective backfill uses a `BatchWriteItem` loader that reads the same NDJSON, with `attribute_not_exists` conditions to avoid overwrites.

---

## 11. Cost estimate (approximate us-east-1 list prices as known in late 2026; verify before committing a budget)

**Prices assumed:**

| Service | Price |
|---|---|
| DynamoDB on-demand | $0.625 per M write request units; $0.125 per M read request units (1 RRU = one strong 4 KB read or two eventually consistent); transactional ops count 2×; storage $0.25/GB-month (first 25 GB covered by the always-free tier); PITR $0.20/GB-month; import $0.15/GB |
| Streams | Free when read by a Lambda trigger |
| Lambda (arm64) | $0.20 per M requests; $0.0000133 per GB-s; always-free 1 M requests + 400k GB-s per month |
| API Gateway HTTP API | $1.00 per M requests |
| API Gateway WebSocket | $1.00 per M messages (32 KB units); $0.25 per M connection-minutes |
| CloudFront | $0.085/GB; $0.0100 per 10k HTTPS requests; always-free 1 TB + 10 M requests per month |
| S3 Standard | $0.023/GB-month; PUT $0.005 per 1k; GET $0.0004 per 1k |
| Cognito | 10k MAU free (Lite/Essentials) |
| CloudWatch | Logs $0.50/GB ingested; alarms $0.10 each per month |
| SSM Parameter Store (standard, SecureString with AWS-managed key) | Free |

**Tournament weekend assumptions:**
- 2 days × 10 h, 300 matches, ~250 registrations, 9 categories (+ levels), 20 courts.
- 5 scorers + 5 organizers on WebSocket (~50 connections including court displays).
- 500 public viewers for ~6 h per day polling `live.json` every 10 s.
- 3 bracket regenerations per category.
- 512 MB arm64 Lambdas, ~120 ms average.

| Item | Volume | Calculation | Cost |
|---|---|---|---|
| DynamoDB writes | Points 24k × 2 WRU; completions 300 × ~13 items × 2 × ~1.5; assignments 300 × 4 × 2; check-ins, generation (~3k items × 3), WS items, RL, audit, GSI amplification (~+20%) | ≈ 150k WRU | $0.09 |
| DynamoDB reads | UoW loads, workspace loads, cached authz, topic queries (~24k), projector (~14k live + ~400 full rebuilds) | ≈ 1.5 M RRU | $0.19 |
| DynamoDB storage / PITR | ~5 MB per tournament | | ~$0.00 |
| Lambda | ~200k invocations (API + broadcaster + projector + authorizer misses), ~3k GB-s | | $0.08 (≈ $0 within the always-free tier) |
| HTTP API | ~120k requests | | $0.12 |
| WebSocket (staff) | ~0.6 M messages + ~0.06 M connection-minutes | | $0.62 |
| CloudFront (public polling + SPA) | 500 × 360 polls/h-day × 12 h ≈ 2.2 M requests; ~7 GB live.json + ~3 GB assets | $2.20 + $0.85 | $3.05 (≈ $0 within the always-free 10 M requests / 1 TB) |
| S3 | ~20k PUT (projector), ~100k origin GET | | $0.14 |
| Cognito | < 10k MAU | | $0 |
| CloudWatch Logs | ~0.5 GB (structured, INFO) | | $0.25 |
| **Weekend total** | | | **≈ $4.50 list; ≈ $1.50 after always-free tiers** |
| If public viewers use WebSocket instead of polling | +500 connections × 360 min × 2 days ≈ 0.36 M connection-minutes; ~18k coalesced broadcasts × 500 ≈ 9 M messages; broadcaster duration ~3k GB-s | | **+≈ $9.20** (messages dominate) |

**Idle month** (no live tournament; ~50 tournaments of history, ~0.5 GB table, ~5 GB S3):

| Item | Cost |
|---|---|
| DynamoDB storage 0.5 GB (within 25 GB always-free) | $0.00 (list $0.13) |
| PITR 0.5 GB | $0.10 |
| S3 5 GB (SPA versions, branding, snapshots) | $0.12 |
| CloudWatch: ~5 alarms + minimal logs | $0.55 |
| Cognito, Lambda, API Gateway, CloudFront at idle traffic | ≈ $0 |
| Route 53 hosted zone, if DNS moves to AWS (a fixed cost outside the pay-per-use core) | $0.50 |
| **Idle month total** | **≈ $0.80–1.30** |

Fixed-cost services deliberately **avoided**:

| Service | Fixed cost |
|---|---|
| NAT Gateway | ~$33/month |
| VPC endpoints | ~$7/month each |
| WAF | $5 + $1 per rule |
| Customer-managed KMS key | $1/month |
| Secrets Manager | $0.40 per secret |
| OpenSearch Serverless | minimum OCUs |
| Provisioned concurrency | |
| DynamoDB provisioned capacity | |

---

## 12. Open questions for the owner

1. **Q1: Public live scores.** CloudFront polling of `live.json` every 3–10 s (default, ≈ $0–3 per weekend) or WebSocket push to public viewers (≈ +$9 per weekend at 500 viewers, and growing linearly)? A hybrid is also possible: WebSocket only on the "live court" public view.
2. **Q2: Global scorekeeper users.** Grant them `scorekeeper` membership on tournaments they have scored before (derivable from `corrections` and `updatedBy` data where it exists), or require organizers to re-invite them?
3. **Q3: Admin list.** Which current `admin` and `organizer` users are legitimate? SEC-01 means `users.role` cannot be trusted.
4. **Q4: `revealVolunteerPin`.** Is it still needed? If not, store only the hash and drop the ciphertext.
5. **Q5: `audit_logs`, `alerts`, `announcements`.** Does production data exist? These collections are default-denied by the rules today.
6. **Q6: Legacy tournament-root `match_scores`.** Are these from `generateSchedule` still live, or can they be dropped after the merge report?
7. **Q7: Retention.** TTL for notifications (proposed 90 days), activity feed, idempotency (72 h), and whether to keep a per-point log (`PT#` items, 30-day TTL) for disputes.
8. **Q8: New bracket ID policy.** Use numeric per-scope counters, as proposed for brackets-viewer. Can someone confirm that migrated server-generated brackets with string ids render correctly today?
9. **Q9: Abuse protection.** Is the strict pay-per-use rule absolute, or is ~$8/month for CloudFront + WAF in front of the API acceptable on top of throttling and DynamoDB counters?
10. **Q10: Password migration.** Lazy Migrate User trigger (keeps passwords; Firebase Auth must stay reachable for ~90 days), or a one-time forced reset?
11. **Q11: Largest supported event.** If a single category can exceed ~200 matches, corrections may need the bulk (lease) path more often.
12. **Q12: Check-in day boundary timezone.** `America/Chicago` is hard-coded today. Make it per tournament?
13. **Q13: Self-registration without sign-in.** Today anyone can register anyone through `/tournaments/:id/register`. The spec requires sign-in and makes the caller the primary player. Is that acceptable for events where a parent registers a child?
14. **Q14: Org-less tournaments.** Legacy tournaments without `orgId` import as org-less (no `ORG#` index keys). Attach them to an org, or leave them?
15. **Q15: Short PINs.** Roles whose current PIN has fewer than 6 digits import disabled. Confirm organizers will be told to set a new PIN.
