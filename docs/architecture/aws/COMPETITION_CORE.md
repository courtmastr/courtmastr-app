# Competition core: command contract (design)

> **Not in `api/openapi.yaml` yet.** These routes are a design. They are not added to the spec in slice 1 because a
> spec entry without a handler breaks CI: route generation, the authz matrix and the drift check all expect a handler
> for every operation. Each slice adds its own routes to the spec together with their handlers.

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
| Venue-day ledger | `PK=VENUE#v SK=LEDGER#<day>` | `ver`, `slots` map: matchId to `court\|start\|end\|flags\|category\|persons`; `windows` list: `court\|holder\|start\|end`; `windowsVer` | schedule and window commands |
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

## Slice 4: official results

| Command (domain function) | Route, `operationId` | Request / response | Authz | Items and conditions |
|---|---|---|---|---|
| Finalise (`appendRevision` with `expectedCurrent: null`) | part of `completeMatch` | `{winner, games}` / `{revision: 1}`; `409 ALREADY_FINAL`; `422 WINNER_REQUIRED` (an official revision always names a winner) | `tournament:scorekeeper`, `volunteer:scorekeeper` | `Put RESULT#m#1` `attribute_not_exists(PK)` in the completion transaction (as in the spike) |
| Correct (`resultsUsedBy`, `correctionDecision`, `appendRevision`) | `POST /tournaments/{t}/matches/{m}/corrections`, `correctMatchResult` | `{winner, games, reason, choice?, confirmedAffected?}` + `If-Match: "<current revision>"` / `{revision, resetContestIds, voidContestIds, activateContestIds, redrawIds}`; `409 DOWNSTREAM_STARTED` or `RESULTS_USED` with `{choices, affected}`; `409 LATER_STAGE_STARTED`; `412 STALE_REVISION` | `tournament:organizer` | `Put RESULT#m#<n+1>` `attribute_not_exists(PK)`; each reset contest released through the floor release path in the same transaction. The decision returns `CorrectionCondition`s: per contest it read, `ConditionCheck st = :read`; one `draws` condition: the corrected contest and the ids of every draw made from it. A contest of unknown status counts as started (fails closed). The direct downstream contest is reset; below it only through a completed feeder, also when the draw is kept. A grand-final reset match (`neededWhen`) fed directly by the corrected contest is activated when the corrected winner now needs it and voided when it no longer does; when the winner changes, `newWinner` is required for this (`422 WINNER_REQUIRED` otherwise). The cascade repeats until nothing is added, so the order of the contests does not matter. Started contests among those reset or voided must be confirmed by `confirmedAffected` naming exactly that list |
| Void (`appendRevision` kind `void`) | part of `resetMatch` | `{reason}` | `tournament:organizer` | As correct |

## Slice 5: league pilot

| Command (domain function) | Route, `operationId` | Request / response | Authz | Items and conditions |
|---|---|---|---|---|
| Lock lineup (`lockLineup`) | `POST /leagues/{l}/sessions/{s}/lineup`, `lockLeagueLineup` | `{personIds}` / `{session}`; `409 NOT_PRESENT {personIds}`, `409 DUPLICATE_PERSON {personIds}` | `org:organizer` | Session `state = :open`; `ConditionCheck` on each person's attendance item |
| Publish fixtures (`rotatingDoublesFixtures`, `checkFixturesAgainstLineup`, then the ledger) | `POST /leagues/{l}/sessions/{s}/fixtures`, `publishLeagueFixtures` | `{venueId, day, start}` + ledger `If-Match` / `{fixtures, incomplete}` | `org:organizer` | Fixture ids `s#G<g>#R<r>` make a retry find the same items (`attribute_not_exists`); slots go through the venue ledger, so the tournament's courts refuse them |
| Result (`appendRevision`, `noteOfficialResult`) | the slice 4 result commands on a fixture | as slice 4 | `org:organizer`, `tournament:scorekeeper` | Also `Update SESSION SET counter = counter + 1` with `state = :locked` (an open or closed session refuses a result). A walkover (winner, no games) counts as played and won for the side that was present, and for nobody on the absent side; it adds no points |
| Close (`closeSession`) | `POST /leagues/{l}/sessions/{s}/close`, `closeLeagueSession` | `{expectedCounter}` / `{session}`; `409 STALE_COUNTER {counter}` | `org:organizer` | `counter = :read AND state = :locked`; the snapshot is stored with the close |
| Reopen (`reopenSession`) | `POST /leagues/{l}/sessions/{s}/reopen`, `reopenLeagueSession` | `{reason}` / `{session}` | `org:organizer` | `state = :closed`; earlier snapshots are kept. The season counts closed sessions only (the latest snapshot of each), so a reopened session counts for nothing until it closes again |
| Standings (`leagueStandings`, `seasonStandings`) | `GET /leagues/{l}/standings`, `getLeagueStandings` | / `{rows}` | `org:organizer`; public through the projector | Read only |

## Registration-keyed code each slice deletes

Planned; confirm the exact list at the start of each slice.

- **Slice 2:** the registration-level check-in handlers (`services/api/src/handlers/check-in/checkInRegistration.ts`,
  `undoCheckIn.ts`, `markNoShow.ts`, `undoNoShow.ts`, `selfCheckIn.ts`, `submitSelfCheckIn.ts`) and
  `packages/domain/src/checkin/presence.ts` give way to per-person attendance. The registration-keyed court checks in
  `services/api/src/matches/courts.ts` (`restBlockers`, the check-in gate) and
  `packages/domain/src/matches/assignmentGate.ts` (`participant1Id`, `participant2Id`, `participantsCheckedIn`) give
  way to `assignToCourt`.
- **Slice 3:** the per-tournament plan in `services/api/src/matches/scheduling.ts` and `schedule.ts`, the
  scheduling handlers it backs (`generateSchedule`, `updateMatchSchedule`, `publishSchedule`, `unscheduleMatch`,
  `clearSchedule`), and the rest and court rules of `packages/domain/src/scheduling/timeScheduler.ts`.
- **Slice 4:** the registration-keyed correction path in `services/api/src/matches/corrections.ts` and the
  `correctMatchScore` and `replaceMatchScores` handlers.
- **Slice 6:** what is left after migration, including the `functions/` copies listed in `packages/domain/README.md`.
