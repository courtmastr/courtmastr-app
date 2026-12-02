# Competition core: command contract (design)

> **Slice 2a is in `api/openapi.yaml`** (see "Slice 2a as built" below); the other slices' routes are still a design.
> A spec entry without a handler breaks CI (route generation, the authz matrix and the drift check all expect a
> handler for every operation), so each slice adds its own routes to the spec together with their handlers.

Slice 1 delivers the rules as pure functions in `packages/domain` (planning, floor, results, league). This document
says how later slices expose them: per command, the route, `operationId`, request and response, authz role,
idempotency and `If-Match`, and the DynamoDB items and conditions. The rules decide on a read; the write carries
conditions, so no rule depends on a read made before the write. The domain functions return those conditions
(`FloorCondition`, `AttendanceCondition`, `BibCondition`, `CorrectionCondition`, `expectedCurrent`, `expectedCounter`, ledger `version`).

Slices: 2 people on the floor, 3 venue courts and the ledger, 4 official results, 5 league pilot, 6 migration and
deletion of the old registration-keyed paths.

## Shared rules

- **Keys are person ids.** Every time-and-place rule (overlap, rest, attendance, bibs, claims) is keyed on the person
  id, never a registration id. A match or fixture carries `personIds`.
- **Errors** are RFC 7807 problems with `code` and `conflicts[]`. Each conflict is
  `{code, conflictingMatchId, courtId, personId, nextFreeAt, holder?, overridable}`, as returned by
  `validatePlacement`. Codes: `COURT_OVERLAP`, `PLAYER_OVERLAP`, `PLAYER_REST`, `OUTSIDE_WINDOW`,
  `SCHEDULE_ASSIGNMENT_LOCKED`, `MATCH_NOT_PLAYABLE`, `NOT_PRESENT`, `ON_DECK_TAKEN`, `PERSON_ON_COURT`, `WRONG_STATE`. A failed write
  condition is `409 STALE_WRITE` and the client re-reads.
- **Overrides:** a body field `override: {reason}` lifts `PLAYER_REST` and `NOT_PRESENT` only. Court overlap and
  person overlap are never overridable. The reason is written to the audit item.
- **Idempotency:** every mutation requires `Idempotency-Key`. The write includes
  `Put IDEM#<principal>#<key>` with `attribute_not_exists(PK)` (spike item `IDEM#<op>`), plus `AUDIT#` and `ACT#`
  items, as in the persistence spike's `tail()`.
- **If-Match:** commands on a versioned item (ledger, revision chain, session) take `If-Match: "<version>"`. A
  mismatch is `412`, a missing header is `428`.

## Item shapes

The persistence spike measured the attributes and conditions below on flat item ids (`PK=<item>#<id>`, `SK=A`); it
did not test these key prefixes. The prefixes are this design's choice, made so that one court and one person are
one item each, whichever competition writes them.

| Item | Key | Attributes | Written by |
|---|---|---|---|
| Court | `PK=VENUE#v SK=COURT#c` (venue court, shared by every competition at the venue) | `currentMatch?`, `onDeck?`, `ver` | floor commands |
| Match | `PK=TOURN#t SK=MATCH#m` | `st` (`ready, called, on_court, in_progress, done`), `courtId?`, `personIds`, `pk` (sorted person ids, the spike's attribute), `ver` | floor and result commands |
| Person claim | `PK=ORG#o SK=CLAIM#p` (one per person in the organization, so a person cannot be on two courts in two competitions) | `matchId?`, `lastFinishedAt?`, `lastMatchId?` | floor commands |
| Attendance | `PK=TOURN#t SK=ATT#<occurrence>#p` | `disposition`, `ver` | check-in desk |
| Bib | `PK=TOURN#t SK=BIB#n` and `SK=PERSONBIB#p` | `personId` / `bib` | check-in desk |
| Result revision | `PK=TOURN#t SK=RESULT#m#<n>` | `kind`, `winner?`, `games?`, `replaces`, `reason?` | results |
| Venue-day ledger | `PK=VENUE#v SK=LEDGER#<day>` | `ver`, `slots` map: matchId to `court\|start\|end\|flags\|category\|persons\|owner` (owner `t:<id>`, `l:<id>` or `x:<slug>`; six-field slots still decode, unowned); `windows` list: `{id, courtId, holder {kind, id, name}, start, end}`; `windowsVer` | schedule and window commands |
| League session | `PK=LEAGUE#l SK=SESSION#s` | `state`, `lineup`, `counter`, `snapshots`, `reopenReasons` | league |

**Where court windows live.** Only on the venue-day ledger item, in its `windows` attribute; there is no separate
window item. In code: `VenueDayLedger.windows` and `windowsVersion`; `bookCourtWindow(ledger, window)` returns the
ledger with both `version` and `windowsVersion` bumped. Every slot change checks the ledger's own windows (a caller
cannot pass others), so the schedule commands check windows through the ledger `ver`. The floor reads the same item:
`FloorState.windows` and `windowsVersion` are what it read, and the `window` condition (`{version}`) becomes a
`ConditionCheck` on `LEDGER#<day>` with `windowsVer = :read`. It is returned whether or not the court has a window
(a court with none is not managed, which is also a decision on the list read), so it always holds on the state the
decision was made from, and a window booked or changed after the read fails the floor write.

**Writes are per attribute.** Floor commands update the court, match and claim items with `SET`/`REMOVE` on the
attributes they change (`SET onDeck = :m`), never a whole-item `Put`, so two commands that each touch one field of
a court (assign sets `currentMatch`, call sets `onDeck`) both keep their value. The seeded property test models
DynamoDB this way. A decision's conditions always hold on the state it was decided from (a property over every
floor command and the check-in desk).

The spike deleted the claim item on release. Rest needs the finish time, so the claim stays and release does
`SET lastFinishedAt, lastMatchId REMOVE matchId` with `matchId = :m`. The ledger stays one item per venue-day: the
spike measured about 58 write units for 400 slots, and `estimateLedgerBytes` keeps an eye on the 400 KB limit.

## Slice 2: people on the floor

| Command (domain function) | Route, `operationId` | Request / response | Authz | Items and conditions |
|---|---|---|---|---|
| Record attendance (`setAttendance`, `recordAttendance`) | `PUT /tournaments/{t}/occurrences/{o}/attendance/{personId}`, `recordPersonAttendance` | `{disposition}` / `{personId, disposition, version, changed}`; `409 PERSON_ON_COURT {conflictingMatchId}` | `tournament:checkin`, `volunteer:checkin` | Only `present` counts as present on the floor; `late`, `standby` and `absent` need the attendance override. Leaving `present` while the person holds a claim is refused ("undo the call first"); it never withdraws the call. `Put ATT#o#p` with `attribute_not_exists(PK)` (version null) or `ver = :read`, plus, when leaving present, `ConditionCheck CLAIM#p attribute_not_exists(matchId)`. The same disposition again writes nothing but still checks `ver = :read` and, for a disposition other than present, the claim, so a stale re-send gets the answer a fresh read would |
| Claim bib (`claimBib`) | `POST /tournaments/{t}/persons/{personId}/bib`, `claimPersonBib` | `{bib?}` / `{bib, created}`; `409 BIB_TAKEN {holder, nextFree}`, `409 PERSON_HAS_BIB {bib}` | `tournament:checkin`, `volunteer:checkin` | One transaction: `Put BIB#n` and `Put PERSONBIB#p`, both `attribute_not_exists(PK)` |
| Assign to court (`assignToCourt`) | `POST /tournaments/{t}/courts/{c}/assign`, `assignCourtMatch` | `{matchId, override?}` / `{match, court, overridden[]}` | `tournament:scorekeeper` | Court `attribute_not_exists(currentMatch) AND attribute_not_exists(onDeck)` (promotion: `onDeck = :m`). Match `st = :read AND pk = :pk` (the people decided on). Per person `CLAIM#p`: `attribute_not_exists(matchId) AND (attribute_not_exists(lastFinishedAt) OR lastFinishedAt <= :finishedBy)`; the rest part is dropped for a person whose rest was overridden. Per person a `ConditionCheck` on `ATT#o#p`: `disposition = :present`, or for a person whose attendance was overridden `ver = :read`. The window `ConditionCheck` on the ledger. An override is recorded on the match (`override: {reason, lifted}`) |
| Call to court (`callToCourt`) | `POST /tournaments/{t}/courts/{c}/call`, `callCourtMatch` | `{matchId, override?}` / `{match, court, overridden[]}` | `tournament:scorekeeper` | The assign blockers exactly: window, court overlap, person overlap, rest, attendance, plus `ON_DECK_TAKEN`. Court `attribute_not_exists(onDeck)`. Match `st = :ready AND pk = :pk`. The same per-person claim, attendance and window conditions as assign. A rest or attendance override needs a reason and is recorded on the match; the promotion on completion carries it and adds no new check |
| Undo call (`undoCall`) | `DELETE /tournaments/{t}/courts/{c}/call`, `undoCourtCall` | `{matchId}` / `{match, court}` | `tournament:scorekeeper` | Court `onDeck = :m`. Match `st = :called AND courtId = :c AND pk = :pk`. `CLAIM#p` `matchId = :m` |
| Replace call (`replaceCall`) | `PUT /tournaments/{t}/courts/{c}/call`, `replaceCourtCall` | `{matchId}` / `{match, court}` | `tournament:scorekeeper` | One transaction, one action per item, conditions from the state read (a person in both matches is written once) |
| Start (`startMatch`) | `POST /tournaments/{t}/matches/{m}/start`, `startMatch` (existing route, new rule) | `{courtId}` / `{match}` | `tournament:scorekeeper`, `volunteer:scorekeeper` | Court `currentMatch = :m`. Match `st = :on_court` |
| Complete, release (`completeMatch`) | `POST /tournaments/{t}/matches/{m}/complete` (existing; slice 4 adds the revision) | `{}` / `{match, court, promoted?}` | `tournament:scorekeeper`, `volunteer:scorekeeper` | Court `currentMatch = :m AND onDeck = :n` when promoting, else `currentMatch = :m AND attribute_not_exists(onDeck)` (the spike's condition: a call that lands meanwhile fails the completion instead of losing its promotion). Match `st = :read AND pk = :pk` (`on_court` or `in_progress`); the promoted match `st = :called AND pk = :pk`. `CLAIM#p` `matchId = :m`. A completed match cannot complete again |
| Reset (`resetMatch`) | `POST /tournaments/{t}/matches/{m}/reset` (existing) | `{reason}` / `{match}` | `tournament:organizer` | Same release path without the finish stamp; never promotes the on-deck match |

Not built in slice 1: the email-proposed, staff-confirmed person merge (no rule beyond "never on name alone").

### Slice 2a as built (server side)

Where the build differs from the table above, the build wins:

- **Routes.** `POST|PUT|DELETE /tournaments/{t}/courts/{c}/call` (`callCourtMatch`, `replaceCourtCall`,
  `undoCourtCall`, the last with `?matchId=`), `GET /tournaments/{t}/court-board` (`getCourtBoard`),
  `PUT /tournaments/{t}/players/{p}/attendance` (`recordPlayerAttendance`, body `{disposition, dateKey?}`) and
  `POST|PUT|DELETE /tournaments/{t}/players/{p}/bib` (`claimPlayerBib`, `changePlayerBib`, `releasePlayerBib`). They take
  the roster player id and resolve the person on the server. Court assignment stays
  `PUT /matches/{m}/court-assignment` with `force` plus a required, non-blank `overrideReason` (`force` without one is
  `422 OVERRIDE_REASON_REQUIRED`). Call, replace and undo need `If-Match` (428 without it). `POST /matches/{m}/announce`
  (`announceMatch`) was partner-exposed, so it stays as a deprecated alias (`Deprecation`, `Sunset: 2027-05-29`): it
  re-notifies a placed or called match, calls a match with a planned court to that court, and answers
  `409 NO_COURT` otherwise. The call sends the `match_ready` notifications, at most once per match in two minutes
  (`TOURN#t / CALLNOTICE#m`, TTL one day). The eight floor routes carry a per-credential rate limit.
- **Person.** `globalPlayerId ?? tournamentPlayerId` (`services/api/src/workspace/persons.ts`). Every roster entry made
  from slice 2a has a global player (an unclaimed one when there is no email; a self-registered partner is created in
  the registration transaction). Legacy rows without one use the roster id, so they are not unique across
  competitions (open item R3 below).
- **Items.** Courts stay `TOURN#t / COURT#c` until slice 3 (venue courts). The match keeps the server `MatchState`:
  called = `scheduled` + `calledCourtId`, on court = `ready` + `courtId`; it stores `personIds` once placed. Claims
  are `ORG#o / CLAIM#p` (`TOURN#t / CLAIM#p` for an org-less tournament). Attendance is `TOURN#t / ATT#<day>#p`;
  bibs `TOURN#t / BIB#<00000n>` and `PERSONBIB#p`.
- **One release function.** `Floor.release` in `services/api/src/matches/floor.ts` frees courts, on-deck calls and
  claims on every path (complete, walkover, reset, correction, unassign, release court, delay, undo and replace call,
  bracket delete or regenerate, repair). `services/api/test/floor-release-paths.test.ts` fails on a court or claim
  write anywhere else.
- **Blockers.** The API maps the domain codes: `PLAYER_OVERLAP` to `PLAYER_BUSY`, `COURT_OVERLAP` to `COURT_BUSY`
  (both never overridable, admin `force` included), `PLAYER_REST` to `REST_TIME` and `NOT_PRESENT` to
  `NOT_CHECKED_IN` (soft, organizer override with a reason, written to the audit). Each blocker carries `personId`,
  `personName`, `courtId`, `courtName`, `conflictingMatchId` and `nextFreeAt`. A write that keeps losing races
  answers `409 FLOOR_CHANGED` (`BIB_CHANGED` for bibs) after six attempts.
- **Starting.** `startMatch` always claims its players and runs the person blockers, with or without a court; the
  override is organizer-only (`force` + `overrideReason`). A match called with an override walks on without a second
  one. `releaseCourt` on a match in progress frees the court and keeps the claims (it keeps playing courtless).
- **Corrections and roster swaps.** A correction that changes a winner releases the downstream match placed on a court
  (court, call and claims). Changing the player of an entry while it is called, on court or playing is
  `409 ENTRY_ON_FLOOR`.
- **Attendance gate (R2).** `settings.requireCheckIn` (default off). When on, assign, call and start refuse a person
  not checked in today (tournament timezone) with the soft `NOT_CHECKED_IN` blocker. The transition turns it on for a
  tournament that already took attendance today, so it behaves as before. Undoing a check-in is per person: the person
  is absent in every event. `PUT /players/{p}/attendance` takes today or a tournament day only
  (`422 DATE_OUT_OF_RANGE`). The registration check-in routes are views over the person items; their `If-Match` is a
  condition of the write, and their answers carry `bibNumber` and `participantBibs`.
- **Bibs.** Numbers 1 to 99999 (`409 NO_BIB_FREE` past the end). A check-in volunteer may claim a bib but not change or
  release one (staff only). The bib audit is written in the bib transaction.
- **Privacy (R6).** A person busy in another competition of the org shows only as "busy in another competition" (no
  court, match or free time) unless the caller is an org admin or platform admin.
- **Floor-clear guard (R5).** Completing, archiving or deleting a tournament is `409 MATCHES_ON_FLOOR` while a match is
  called, on court or in progress; the problem names up to ten matches and lists their ids.
- **Rest** is stamped on the claim when a placed match is played to the end or a player retires, and also when a match
  scored without a court finishes. A match on court from before slice 2a (no `personIds`) completes and frees its
  court, and stamps no rest.
- **Transition (R4).** `POST /matches/consistency-check?repair=true` creates missing claims for live matches
  (`MISSING_PERSON_CLAIM`), reports `PERSON_CLAIM_CONFLICT` without taking a claim, frees claims whose match is final,
  missing or not theirs (`STALE_PERSON_CLAIM`), turns every `CHECKIN#` item into `ATT#` items and deletes it
  (`LEGACY_CHECK_IN`), sets `requireCheckIn` (`CHECK_IN_SETTING`), and moves registration bibs to person bibs and
  removes the registration field (`LEGACY_BIB`, `BIB_CONFLICT`). It is idempotent, and the attendance and bib parts
  also run once per tournament on the first registration list, match list or court board (`TOURN#t / TRANSITION#2a`).
  Nothing reads `CHECKIN#` items or the registration `bibNumber` any more; `services/migrate` writes `ATT#`, `BIB#` and
  `PERSONBIB#` items.
- **Open items.** R3: legacy roster rows without a global player keep the roster id as the person, so the same person
  in two competitions is two people until their rows are linked. The reverse delta
  (`services/migrate/src/reverse-delta.ts`) still reads legacy `CHECKIN#` items and does not carry `ATT#` items back to
  Firestore. The REST `conflictingMatchId` of a rest blocker may name another competition's last match for an org
  admin (by design of R6).

## Slice 3: venue courts, windows and the ledger

| Command (domain function) | Route, `operationId` | Request / response | Authz | Items and conditions |
|---|---|---|---|---|
| Book court window (`bookCourtWindow`) | `POST /venues/{v}/days/{day}/windows`, `bookCourtWindow` | `{courtId, holder, start, end}` / `{window}`; `409 COURT_WINDOW_CONFLICT {holder, courtId, until}` | `org:organizer` | On the ledger item (see "Where court windows live"): `SET windows, ver = ver + 1, windowsVer = windowsVer + 1` with `ver = :read` |
| What-if preview (`planSchedulePreview` with `plannerObstacles`) | `POST /venues/{v}/days/{day}/schedule/preview`, `previewVenueDaySchedule` | `{categoryIds, mode, startAt, durations?}` / `{assignments, unscheduled, recommendations}` | `tournament:organizer` | Read only, writes nothing |
| Generate or regenerate categories (`replanCategories`) | `POST /venues/{v}/days/{day}/schedule/generate`, `generateVenueDaySchedule` | `{categoryIds, ...preview inputs}` + `If-Match` / `{ledgerVersion, slots, unscheduled}` | `tournament:organizer` | `Put LEDGER#day` (or `Update SET slots.#m`) with `ver = :read`. Locked, published and live slots never move: a regenerate keeps them even when the plan includes them, and plans the rest around them. The planner holds the court break after fixed slots too, and every plan it returns is accepted by the ledger rule (a property test) |
| Move slot (`moveSlot`) | `PATCH /venues/{v}/days/{day}/schedule/slots/{m}`, `moveScheduleSlot` | `{courtId, start, end, override?}` + `If-Match` / `{ledgerVersion, overridden[]}` or `409 {conflicts[]}` | `tournament:organizer` | `Update SET slots.#m = :v, ver = ver + 1` with `ver = :read`. A change of people at the same court and time is validated like a move |
| Lock (`lockSlots`) | `POST /venues/{v}/days/{day}/schedule/lock`, `lockScheduleSlots` | `{matchIds}` + `If-Match` | `tournament:organizer` | Same ledger condition |
| Publish category (`publishCategory`) | `POST /venues/{v}/days/{day}/schedule/publish`, `publishCategorySchedule` | `{categoryId}` + `If-Match` | `tournament:organizer` | Same ledger condition; the projector writes the public schedule |

Every applied change, a lock or publish included, bumps the ledger version by one. An empty regenerate also bumps it.

**Owners (section 4.1, as built in 3b-1).** A slot's `owner` is a competition token, compared directly with a window's
holder. The domain uses it in no rule. The store does: plan copies go to the owner's MatchState only (a league or
external slot has none), `GET /tournaments/{t}/venue-days/{day}` (`getTournamentVenueDay`) returns the tournament's own
slots with people and every other slot as a busy block `{courtId, startAt, endAt, holderName}`. Another holder is named
only when it is a publicly visible tournament of the same org, resolved at read time; everyone else (another org, a
draft, a league or external holder, an unowned slot) reads as "In use". Plan conflicts hide the other side's match id, and
`PUT /tournaments/{t}/venue` refuses `VENUE_HAS_PLAN` while the old venue's ledger holds an open slot owned by `t`.

**Tournament ledger commands (as built in 3b-2).** Under `/tournaments/{t}/venue-days/{day}`: `POST windows`
(`bookCourtWindow`), `DELETE windows/{w}` (`releaseCourtWindow`), `PUT` and `DELETE schedule/slots/{m}`
(`placeScheduleSlot`, `removeScheduleSlot`), `POST schedule/locks` (`setScheduleLocks`), `POST schedule/publish` and
`schedule/unpublish` (`publishCategorySchedule`, `unpublishCategorySchedule`); organizers and org admins only. Each
requires `If-Match` with the ledger version (428 missing, 412 stale), repairs stale plan copies first, runs one domain
function, and commits the ledger save, an `ADD plans` on the `USE#t` item (conditioned on it existing, else 409
`VENUE_CHANGED`), the audit entry and the idempotency record in one transaction. Plan copies are written after the
commit. A command that changes nothing (a lock on a locked slot, a publish with nothing new) writes nothing and keeps
the version. Every response is the tournament's venue-day view with the new ETag. Placement conflicts return 409 with
the first conflict as `code` and every conflict in `conflicts[]`, another event's match id as null. Another owner's slot
or window answers 404 (`MATCH_NOT_FOUND`, `SLOT_NOT_FOUND`, `WINDOW_NOT_FOUND`), and publish touches only the
tournament's own slots. A match is planned on one venue day at a time: placing it sets a `planClaim = <day>@<version>` attribute on
its MatchState in the ledger's transaction, the version being the one that save writes. A claim is never released.
Another day may replace it only once it is stale: that day's ledger has reached the claim's version and holds no slot
for the match. Until then a second day answers 409 `MATCH_PLANNED_ON_OTHER_DAY`, even while the first day's copy is
still unwritten. A match planned before claims existed has no claim, so its plan copy (`planDay` with a planned time)
stands in for it; a value without a version (PR 348) counts as version 0. Generate (3b-3) plans more matches than one
transaction holds, so it claims each match new to the day just before its save, at the version the save will write: a
racing command makes the save fail, and the claims it left go stale once the day moves past that version. A plan-copy
set lands only while its day holds the claim (or none does), so a late copy from a day the match has left cannot
overwrite the newer day's copy; reconcile leaves another day's copy alone. `planClaim`, like `bulkLease`, is not part of
MatchStateRecord, so read-modify-write paths never copy it back; a bracket session's whole-item put carries over the
claim it loaded. Generate plans a knockout match whose players are not known yet after its feeders plus the rest. Plan copies
do not bump the match's `ver` (`planVer` orders them), so a scorer's If-Match survives a publish; in turn every
`ver`-conditioned match write is an update that leaves plan fields it did not change as stored (`writeMatchState`), so a
write from an older read never brings back a moved or cleared plan. A person clash with another event shows our own
court and no end time. A window never covers another owner's slot (409 `COURT_WINDOW_CONFLICT` with that owner and the
slot's end). A ledger save that grows the day past 500 windows or 1000 slots, or grows the stored item past 350 KB (UTF-8
bytes, a moved slot or a long name included), answers 409 `VENUE_DAY_FULL`; a save that shrinks it always goes through.

**Floor and windows (as built in 3b-4).** Assign and call read today's venue-day ledger (the venue-local date of now)
and pass its windows to the floor domain. A court with no window today stays unmanaged. On a court that has windows, the
tournament must hold the court now, else 409 `OUTSIDE_WINDOW` (not overridable). Another holder is named only by the
venue-day policy (`holderNamer`: never an unpublished tournament or an outside group), and when its window ends
(`nextFreeAt`) is given only to organizer-level callers, as the venue-day commands do. The floor transaction carries a ConditionCheck `windowsVer = :read` on that ledger item, so a
window booked or released meanwhile cancels it and the floor retry decides again on fresh windows.
Every ledger change reaches the broadcaster (`Ledger` is in its stream filter) and becomes `scheduleUpdated
{tournamentId, venueId, day, version}` on the channel of each tournament using the venue, for staff and volunteers
only; a public ticket gets neither that nor the resync of a removed ledger.

**Org venue-day routes (as built in 3b-2).** Under `/orgs/{orgId}/venues/{venueId}/days/{day}` (org admins and
organizers): `GET` (`getVenueDay`) shows every holder's windows with their stored holder and every slot as a busy block
named for a tournament or league of the org, never people or match ids. `POST windows` (`bookVenueWindow`) books for a
league of the org (its own name is stored) or an external group (a new one gets a generated id, `x:<id>`, so lookalike names never merge; `id` alone rebooks a
holder already booked that day), and `DELETE
windows/{w}` (`releaseVenueWindow`) releases league and external windows only (409 `WINDOW_HELD_BY_TOURNAMENT`). Same
If-Match, ledger save, org audit (`schedule.window_booked` / `released`) and idempotency as the tournament commands, with
no plan copies. Both views turn ledger minutes into instants with the venue's timezone, else its org's, never the
reader's. A venue day must be a calendar date (400 `INVALID_VENUE_DAY`), and the org routes do not serve a tournament's
own transition venue (404). A league is a tournament record of kind league, and its slots and windows share the
`l:<id>` token (`competitionToken`, 5a-2a), so a league window's release sees the league's slots. Routing the legacy schedule routes through the ledger, generate and preview follow in later 3b slices.

Plan copies compare `planVer` only within the same `planDay` (versions count per venue day): a set from another day
replaces the copy, a removal clears it only while it still names that day, and a removal also clears the published copy.
The venue switch deletes `USE#t` only while its `plans` counter is unchanged from its read (PR 344), and every ledger
command bumps that counter, so a command racing the switch either fails or makes the switch refuse.

## Slice 4: official results

| Command (domain function) | Route, `operationId` | Request / response | Authz | Items and conditions |
|---|---|---|---|---|
| Finalise (`appendRevision` with `expectedCurrent: null`) | part of `completeMatch` | `{winner, games}` / `{revision: 1}`; `409 ALREADY_FINAL`; `422 WINNER_REQUIRED` (an official revision always names a winner) | `tournament:scorekeeper`, `volunteer:scorekeeper` | `Put RESULT#m#1` `attribute_not_exists(PK)` in the completion transaction (as in the spike) |
| Correct (`resultsUsedBy`, `correctionDecision`, `appendRevision`) | `POST /tournaments/{t}/matches/{m}/corrections`, `correctMatchResult` | `{winner, games, reason, choice?, confirmedAffected?}` + `If-Match: "<current revision>"` / `{revision, resetContestIds, voidContestIds, activateContestIds, redrawIds}`; `409 DOWNSTREAM_STARTED` or `RESULTS_USED` with `{choices, affected}`; `409 LATER_STAGE_STARTED`; `412 STALE_REVISION` | `tournament:organizer` | `Put RESULT#m#<n+1>` `attribute_not_exists(PK)`; each reset contest released through the floor release path in the same transaction. The decision returns `CorrectionCondition`s: per contest it read, `ConditionCheck st = :read`; one `draws` condition: the corrected contest and the ids of every draw made from it. A contest of unknown status counts as started (fails closed). The direct downstream contest is reset; below it only through a completed feeder, also when the draw is kept. A grand-final reset match (`neededWhen`) fed directly by the corrected contest is activated when the corrected winner now needs it and voided when it no longer does; when the winner changes, `newWinner` is required for this (`422 WINNER_REQUIRED` otherwise). The cascade repeats until nothing is added, so the order of the contests does not matter. Started contests among those reset or voided must be confirmed by `confirmedAffected` naming exactly that list |
| Void (`appendRevision` kind `void`) | part of `resetMatch` | `{reason}` | `tournament:organizer` | As correct |

### Slice 4 as built (PR 4a)

- Revision item `TOURN#t / RESULT#<m>#<0000n>` (`keys.resultRevision`), put in the finalize transaction of the command. `MatchState.resultRevision` is the current number; a write reads no revision item, because the domain only needs the current number and whether the match is final.
- Draw ids are `elim-<stageId>` and `levels-<categoryId>` (the API `Id` pattern has no colon). The category scope header holds `usedStages`; level-bracket writes update it with the header version moved. A bulk-flush recovery leaves it alone, because the lease never changes it.
- The per-contest conditions are `ConditionCheck ver = :read` on the downstream MatchStates the flush does not rewrite; the header version covers the draws condition.
- A reset passes `newWinner: 'A'` to the decision: with no winner, a grand-final reset is not needed.
- Revision `sides` hold registration and person ids; the API body leaves out `sides` and `rules`.

## Slice 5: league pilot

| Command (domain function) | Route, `operationId` | Request / response | Authz | Items and conditions |
|---|---|---|---|---|
| Lock lineup (`lockLineup`) | `POST /leagues/{l}/sessions/{s}/lineup`, `lockLeagueLineup` | `{personIds}` / `{session}`; `409 NOT_PRESENT {personIds}`, `409 DUPLICATE_PERSON {personIds}` | `org:organizer` | Session `state = :open`; `ConditionCheck` on each person's attendance item |
| Publish fixtures (`rotatingDoublesFixtures`, then the venue-day planner) | `POST /tournaments/{l}/league-sessions/{s}/fixtures`, `publishLeagueFixtures` | `{startAt?, endAt?}` (default the session's) + ledger `If-Match` of the session day / `{fixtures, incomplete, unscheduled, venueDay}` | `org:admin`, `tournament:organizer` | Fixture keys `<s>-G<g>-R<r>` make a retry find the same registrations and stages; fixtures are created after the version check, then the session's hidden category is planned as one ledger command (owner `l:<league>`), inside the league's windows |
| Result (`appendRevision`, `noteOfficialResult`) | the slice 4 result commands on a fixture | as slice 4 | `org:organizer`, `tournament:scorekeeper` | Also `Update SESSION SET counter = counter + 1` with `state = :locked` (an open or closed session refuses a result). A walkover (winner, no games) counts as played and won for the side that was present, and for nobody on the absent side; it adds no points |
| Close (`closeSession`) | `POST /leagues/{l}/sessions/{s}/close`, `closeLeagueSession` | `{expectedCounter}` / `{session}`; `409 STALE_COUNTER {counter}` | `org:organizer` | `counter = :read AND state = :locked`; the snapshot is stored with the close |
| Reopen (`reopenSession`) | `POST /leagues/{l}/sessions/{s}/reopen`, `reopenLeagueSession` | `{reason}` / `{session}` | `org:organizer` | `state = :closed`; earlier snapshots are kept. The season counts closed sessions only (the latest snapshot of each), so a reopened session counts for nothing until it closes again |
| Standings (`leagueStandings`, `seasonStandings`) | `GET /leagues/{l}/standings`, `getLeagueStandings` | / `{rows}` | `org:organizer`; public through the projector | Read only |

## Registration-keyed code each slice deletes

Planned; confirm the exact list at the start of each slice.

- **Slice 2** (2a deleted the registration-keyed court checks in `matches/courts.ts`, the client next-bib logic, the
  `CHECKIN#` key helpers and readers, the migration's `CHECKIN#` writer and the domain `evaluateAssignmentBlockers`;
  `announceMatch` is a deprecated alias until its sunset; the registration check-in handlers now write person
  attendance; left for 2b: the items below): the registration-level check-in handlers (`services/api/src/handlers/check-in/checkInRegistration.ts`,
  `undoCheckIn.ts`, `markNoShow.ts`, `undoNoShow.ts`, `selfCheckIn.ts`, `submitSelfCheckIn.ts`) and
  `packages/domain/src/checkin/presence.ts` give way to per-person attendance. The registration-keyed court checks in
  `services/api/src/matches/courts.ts` (`restBlockers`, the check-in gate) and
  `packages/domain/src/matches/assignmentGate.ts` (`participant1Id`, `participant2Id`, `participantsCheckedIn`) give
  way to `assignToCourt`.
- **Slice 3:** the per-tournament plan in `services/api/src/matches/scheduling.ts` and the write half of `schedule.ts`
  (done in spec 03 PR 3b-3: the deprecated handlers `generateSchedule`, `updateMatchSchedule`, `publishSchedule`,
  `unscheduleMatch` and `clearSchedule` are adapters in `services/api/src/schedule/legacy.ts` over the venue-day
  ledger; left: the rest and court rules of `packages/domain/src/scheduling/timeScheduler.ts`, still imported by
  domain and web tests).
- **Slice 4:** the registration-keyed correction path in `services/api/src/matches/corrections.ts` and the
  `correctMatchResult` (was `correctMatchScore`) and `replaceMatchScores` handlers.
- **Slice 6:** what is left after migration, including the `functions/` copies listed in `packages/domain/README.md`.
