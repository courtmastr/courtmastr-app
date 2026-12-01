# Spec 03: Slice 3, venue and court calendar

Planner spec for the builder. Base: `master` with slice 2 (PR 326 and spec 02) merged.
Read first: `docs/architecture/aws/COMPETITION_CORE.md` ("Item shapes", "Slice 3"), and the proposal file sections "How the court calendar works" and Rehearsal A step 2, Rehearsal B step 1.
Facts were read on PR 326's branch on 2026-11-30 and checked again on `master` at 1d189c7 on 2026-12-01. Section 11 lists what was confirmed.

## 1. Goal

Courts belong to a venue. Every planned slot of a venue-day lives in one ledger item with one version. Generate, regenerate, place, move, lock and publish are one conditional write each, checked by the rules merged in slice 1 (`packages/domain/src/planning`). Two people editing at once never break a rule, and the loser sees a re-check message.

Done when: Rehearsal A step 2 and Rehearsal B step 1 pass on staging, then the calendar checkpoint (section 9) passes. Slice 5 does not start before that.

## 2. What exists

| Piece | Where | State |
| --- | --- | --- |
| Ledger rules: `applyLedgerChanges`, `replanCategories`, `moveSlot`, `lockSlots`, `publishCategory`, `bookCourtWindow`, `plannerObstacles`, `slotsFromPlan`, `encodeLedgerSlot`, `estimateLedgerBytes` | `packages/domain/src/planning/ledger.ts` | Built and tested. No handler calls them |
| Planner, placement validator, recommendations | `planning/planner.ts`, `placement.ts`, `recommendations.ts` | Built (ported from the platform) |
| Today's plan | `services/api/src/matches/scheduling.ts`, `schedule.ts`; plan fields on each `MatchState` (`plannedStartAt`, `plannedCourtId`, `lockedTime`, `scheduleStatus`) | Per-match writes in chunks of 95, not atomic |
| Courts | `TOURN#t / COURT#c`, created per tournament | No venue record anywhere in the API |
| One-time transition marker | `keys.transition(t, name)` (used by `2a`) | Reuse for `3a` |
| Schedule write routes | `generateSchedule`, `updateMatchSchedule`, `publishSchedule`, `unscheduleMatch`, `clearSchedule` | All list `partner:manage`. They must keep working |

## 3. Design decisions (made here, do not reopen)

1. **Venue.** A venue belongs to an organization and owns courts. A tournament names one `venueId`. Court ids do not change.
2. **Existing data.** On first load after deploy, transition `3a` gives each tournament its own venue named from `tournament.location`, else "{tournament name} venue", with the tournament's timezone, and moves its court items. New tournaments pick an org venue or create one.
3. **Court items move** to `PK=VENUE#v SK=COURT#c` with every attribute kept (`currentMatch`, `onDeck`, `ver`). Live court state must be shared before the league plays on a shared court.
4. **Ledger.** One item `PK=VENUE#v SK=LEDGER#<day>`. `day` is the venue-local date. Times are minutes from that day's start. It is the only authority for planned court, time, lock, publish and windows.
5. **Plan fields on `MatchState` stay as a derived copy** for the queue, public pages, push and mobile. No rule reads them. Each copy carries `planVer` (the ledger version that wrote it).
6. **Routes hang under the tournament**, so authz keeps `resource: tournament:{tournamentId}`. Org-level venue routes hang under `/orgs/{orgId}`. No new authz resource kind.
7. **Old schedule write routes become adapters** over the new commands. The old read routes are re-implemented over the ledger.
8. **A later match whose players are filled by a result** does not rewrite the ledger. Reads compute a plan conflict for it.
9. **Limits accepted:** rest across midnight and one person at two venues are not checked at planning. The live claim stops the second court.

## 4. Data model

| Item | Key | Attributes |
| --- | --- | --- |
| Venue | `VENUE#v / META` | `id, orgId, name, timezone, address?, ver, createdAt, updatedAt` |
| Org venue listing | `ORG#o / VENUE#v` | `venueId, name` (org-less legacy tournaments: `TOURN#t / VENUE#v`) |
| Venue use | `VENUE#v / USE#t` | `tournamentId, holderName, status`. Written when a tournament sets its venue. Routes court and ledger stream events to tournament channels and read models |
| Court | `VENUE#v / COURT#c` | As today, plus `venueId` |
| Ledger | `VENUE#v / LEDGER#<day>` | `ver`, `windowsVer`, `slots` map matchId to `encodeLedgerSlot` string, `windows` list of `{id, courtId, holder: {kind: tournament\|league\|external, id?, name}, start, end}`, `updatedAt` |
| Match plan copy | on `MatchState` | Existing plan fields plus `planVer`, `planDay` |

Add the keys to `services/api/src/data/keys.ts` with id validation. Update `docs/architecture/aws/DYNAMODB_DESIGN.md` and `COMPETITION_CORE.md` in the same PR that adds each item.

**Write rules**

- Every ledger command: read the ledger consistently, run the domain function, then one `Update` with `ver = :read` (or `attribute_not_exists(PK)` for the first write), in one transaction with the audit and idempotency items. A failed condition answers `409 STALE_WRITE`.
- After the commit, write plan copies for the changed matches in chunks of 95: `SET plannedStartAt, plannedEndAt, plannedCourtId, lockedTime, scheduleStatus, planVer = :v, planDay ADD ver :one` with `attribute_not_exists(planVer) OR planVer < :v`. No condition on `ver`. A removed slot clears the fields the same way.
- `reconcilePlanCopies(venueId, day)`: for each slot whose match copy has `planVer` below the slot's last change, rewrite the copy. Run it at the start of every ledger command and inside `checkMatchConsistency`. Keep per-slot `changedAt` version in the encoded slot only if needed; otherwise compare values.
- Published copy for the public page keeps using `publishedSlot(ms)` in `services/projector/src/serializers.ts`: it changes only on publish. Unpublish clears the `P` flag and leaves the published copy until the next publish. This fixes the slice 0 defect "re-planning blanks public times".

### 4.1 Slot owner and window holder (planner ruling, 2026-12-01, before 3b)

- **One competition token** names who owns a slot or holds a window: `t:<tournamentId>`, `l:<leagueId>` (slice 5), `x:<slug>` for an external holder with no record. It is the `competitionId` the planning domain already takes, and the `holder` string of the domain `CourtWindow`.
- **Slot owner.** The domain `LedgerSlot` gains an optional 7th field `owner` (the token), encoded `court|start|end|flags|category|persons|owner`. Decode still accepts 6 fields (owner undefined). The domain carries it and never uses it in a rule. The store always writes it. The field is named `owner`, not `tournamentId`, so league fixtures need no change.
- **Windows.** The store keeps `holder {kind, id?, name}` for display and passes the token to the domain. A slot is "own" when its `owner` equals the caller's token.
- **Store rules that read the owner:** plan-copy writes go to the owner's `MatchState` key; `getTournamentVenueDay` returns own slots in `slots` and every other owner's as `busy` blocks (court, time, holder name, no people, no match id); place, move, remove, lock and unlock on a slot of another owner answer `404 MATCH_NOT_FOUND` (do not reveal it); `VENUE_HAS_PLAN` counts own slots only; `scheduleUpdated` and `reconcilePlanCopies` fan out per owner.
- A slot with no owner (only possible from a 6-field encoding in tests) is owned by nobody: readable as busy, refused for every write.
- **3b split accepted:** 3b-1 store, reconcile and venue-day read; 3b-2 commands and contract; 3b-3 preview and generate, adapters, old scheduler removed; 3b-4 floor window condition, `scheduleUpdated`, stream filter; 3b-5 race suite. The staging gate and the calendar checkpoint run once, after 3c.

## 5. Contract (OpenAPI first)

All mutations take `Idempotency-Key`. Ledger commands take `If-Match: "<ledger version>"` (missing 428, mismatch 412) and return the new version as `ETag`. Errors are problems with `code` and `conflicts[]` as in `COMPETITION_CORE.md` "Shared rules". `override: {reason}` lifts `PLAYER_REST` only, for organizers.

**Org venue routes** (`resource: org:{orgId}`; writes `platform:admin, org:admin, org:organizer`; reads add the org member read term used by `listOrgTournaments`)

| Operation | Route |
| --- | --- |
| `listVenues`, `createVenue` | `GET`, `POST /orgs/{orgId}/venues` |
| `getVenue`, `updateVenue` | `GET`, `PATCH /orgs/{orgId}/venues/{venueId}` |
| `createVenueCourt`, `updateVenueCourt`, `deleteVenueCourt` | `POST .../venues/{venueId}/courts`, `PATCH`, `DELETE .../courts/{courtId}` |
| `getVenueDay` | `GET .../venues/{venueId}/days/{day}`: windows of every holder, slots as busy blocks without people |
| `bookVenueWindow`, `releaseVenueWindow` | `POST .../days/{day}/windows` with `{courtId, holder, start, end}`, `DELETE .../windows/{windowId}`. Holder kind `league` or `external` only |

**Tournament routes** (`resource: tournament:{tournamentId}`; writes `platform:admin, org:admin, tournament:organizer`; reads add `tournament:scorekeeper, tournament:checkin`)

| Operation | Route | Body and result |
| --- | --- | --- |
| `setTournamentVenue` | `PUT /tournaments/{t}/venue` | `{venueId}`. Refused with `VENUE_IN_USE` once the tournament has a window, a slot or a court in use |
| `getTournamentVenueDay` | `GET /tournaments/{t}/venue-days/{day}` | `{venueId, day, version, windows[], slots[], busy[], unscheduled[], planConflicts[]}`. `slots` are this tournament's, with people names. `busy` are other holders' blocks: court, time, holder name only |
| `bookCourtWindow`, `releaseCourtWindow` | `POST`, `DELETE /tournaments/{t}/venue-days/{day}/windows[/{windowId}]` | `{courtId, start, end}`. `409 COURT_WINDOW_CONFLICT {holder, courtId, until}`. Release is refused with `OUTSIDE_WINDOW` while own slots sit in it |
| `previewVenueDaySchedule` | `POST .../venue-days/{day}/schedule/preview` | `{categoryIds (priority order), levelIds?, mode, startAt, endAt?, matchDurationMinutes?, minRestMinutes?, bufferMinutes?, courtIds?}` gives `{assignments, unscheduled, recommendations, basedOnVersion}`. Writes nothing |
| `generateVenueDaySchedule` | `POST .../schedule/generate` | Same inputs. Gives `{version, slots, unscheduled}`. Locked, published, called and live slots never move |
| `placeScheduleSlot` | `PUT .../schedule/slots/{matchId}` | `{courtId, start, end, override?}`. Places an unscheduled match or moves a slot. `409 {conflicts[]}` |
| `removeScheduleSlot` | `DELETE .../schedule/slots/{matchId}` | Draft slots only |
| `setScheduleLocks` | `POST .../schedule/locks` | `{matchIds, locked}` |
| `publishCategorySchedule`, `unpublishCategorySchedule` | `POST .../schedule/publish`, `.../unpublish` | `{categoryId}` |

`mode` is `sequential | parallel_locked | parallel_flexible` (`SchedulePlannerMode`). Times on the wire are ISO date-times; the handler converts to ledger minutes with the venue timezone.

**Changed**

- `Tournament`: add `venueId`. `Court`: add `venueId`.
- **Two court shapes (planner ruling, 2026-12-01, PR 337).** `Court` stays the tournament view and keeps `tournamentId` required: it is the tournament of the route it was read through, filled from the path, not stored on the item. Tournament routes and partners see no change. Org venue routes return a new `VenueCourt`: `{id, venueId, name, number, status, createdAt, updatedAt}`, with no `tournamentId`, no `currentMatch` and no on-deck fields. The court item under `VENUE#v` drops its stored `tournamentId`. When another holder's match is on the court, the tournament view shows `status: in_use` plus `heldBy: {holderName}` and no match body. `courtUpdated` is sent to each tournament in `VENUE#v / USE#*`, each event carrying that tournament's id.
- Tournament court routes (`listCourts`, `createCourt`, `updateCourt`, `deleteCourt`, maintenance) keep their paths and authz and act on the venue's courts. The partner API uses them.
- `generateSchedule`, `updateMatchSchedule`, `publishSchedule`, `unscheduleMatch`, `clearSchedule`: mark `deprecated: true`, keep request and response shapes, implement by calling the new commands with a fresh read (no `If-Match` from old clients; retry on `STALE_WRITE` up to 3 times). `getSchedule` and `listCourtBlocks` read the ledger.
- Adapter rulings (2026-12-01, 3b-3 part 2). There are no live partners or production users, so a narrower deprecated route is acceptable; list each under breaking changes.
  - `updateMatchSchedule`: a time without a court is refused with `422 COURT_REQUIRED`. Never pick a court for the caller. `plannedCourtId: null` with no time means unschedule.
  - `generateSchedule`: one venue day per request, `courtIds` = every court of the venue the tournament may use. A request that crosses days is refused with `422 MULTI_DAY_NOT_SUPPORTED`. The web app stops calling this route in 3c.
  - `publishSchedule`: `scheduleVersion` is accepted and ignored (the ledger has no tournament-wide draft version; `SCHEDULE_VERSION_MISMATCH` is retired). Publish each category on every venue day that holds its drafts, days in date order, each day its own transaction with the `STALE_WRITE` retry. Stop at the first failing day and return that error; repeating the call is safe because published slots are skipped. `getSchedule` keeps the `scheduleVersion` field in its shape.
- `CourtBoard.waiting[]` and venue-day slots: add optional `planConflict {personId, personName, conflictingMatchId, courtId}`. It never blocks a call; the live claim does.
- Realtime: new envelope type `scheduleUpdated {tournamentId, venueId, day, version}` on `tournament/{t}`, staff and volunteer only. Sent on every ledger change to each tournament in `VENUE#v / USE#*`.

Domain additions, tests first: `unlockSlots` and `unpublishCategory` (flag removal, bump version), `placeSlot` (a new slot through `applyLedgerChanges`), `releaseCourtWindow`, `planConflictsOf(ledger, currentPersonIdsByMatch)`.

## 6. Three pull requests

### PR 3a: venue records and court move (no behaviour change)

- Keys, `Venue` repo, org venue routes, `setTournamentVenue`.
- Transition `3a`, run where `2a` runs (first load of a tournament's floor data): one transaction per tournament that puts the venue, listing and use items, puts each court under the venue, deletes the old court items, sets `tournament.venueId` and the marker. Each court move is conditional on the court's `ver`. Retry on conflict. Idempotent.
- Switch every court reader and writer to the venue key: `repos.courts`, `services/api/src/matches/floor.ts`, `courts.ts`, the queue, `services/projector/src/source.ts` (`READ_PREFIXES` no longer finds courts under the tournament), `services/realtime/src/broadcaster.ts` (`tournamentOf(PK)` fails for `VENUE#`: route by the use items, cached 30 s), the partner court feeds, `services/migrate`.
- The 2a test "no other file writes a court or a claim" must still pass.
- Safety net: the existing integration, authz, projector and race suites pass unchanged except for key fixtures.

### PR 3b: ledger and schedule commands (server)

- `services/api/src/schedule/ledger-store.ts`: load, conditional save, encode and decode, `reconcilePlanCopies`.
- `services/api/src/schedule/commands.ts`: one function per route in section 5. Each builds `LedgerContext` from tournament settings (rest, break) and `liveMatchIds` (matches called, on court or in progress).
- Generate: reuse candidate loading and `computeFeeders` from `matches/scheduling.ts`; people come from `personIds`, falling back to the registrations' people when it is missing (section 11); call `planSchedulePreview` with `plannerObstacles`, then `replanCategories`. A knockout match with unknown players is planned after its feeders plus rest (move the feeder-ordering rule here; slice 1 left Rehearsal A's final unscheduled for this reason).
- Floor: `Floor` loads the venue-day ledger windows and adds the `window` condition (`windowsVer = :read`) the domain already returns. Assigning outside the tournament's window answers `OUTSIDE_WINDOW`. A court with no window stays unmanaged.
- Adapters for the five deprecated routes. Delete the bodies of `matches/scheduling.ts` and the write half of `schedule.ts`, and the rest and court rules of `packages/domain/src/scheduling/timeScheduler.ts` once nothing imports them.
- Broadcaster: `Ledger` item type to `scheduleUpdated`. Terraform stream filter updated. Never sent to public tickets.
- Audit: one entry per command with the ledger version before and after, and the override reason.

### PR 3c: schedule screens

Load `ui-ux-pro-max` and `coding-patterns` first.

- Ruling 2026-12-01: the planner is a new staff route, `/tournaments/:tournamentId/planner` (requires sign-in, organizer). `/tournaments/:tournamentId/schedule` is the legacy public schedule link (no sign-in, redirects to `/t/:slug`, and `/tournaments/:id/live` redirects into it for TV boards) and is left alone. Match Control's schedule mode becomes a link to the planner; delete that mode's code from `MatchControlView.vue`.
- `src/stores/schedule.ts`: state `venueDay`, `version`; actions for every route in section 5; each sends `If-Match`.
- **Re-check flow.** On 412 or `STALE_WRITE`: reload the venue-day, resend the same intent once with the new version and a new idempotency key, then show a banner: "Someone else changed the schedule. Your change was re-checked and applied." or "...and refused: {conflict text}". Never silent.
- Subscribe to `scheduleUpdated`; reload when `version` is higher than held. Show "Updated by another organizer" for 5 s.
- **Planner panel** (from the platform's planner page): categories in priority order (drag to reorder), court mode (three modes), start time, match length, rest field, courts, optional end. **Preview** shows ghost slots on the grid, the unscheduled list with reasons, and recommendations. **Apply** runs generate. Preview stays enabled after publishing.
- **Grid**: keep `ScheduleGridView.vue`, its legend and `scheduleExport.ts`. Add: a visible lock icon and toggle per slot; published and draft styling; other holders' windows hatched with the holder name; area outside own windows greyed; plan-conflict marker.
- **Move**: keep `ScheduleMatchDialog.vue` and `MoveAnywayDialog.vue`. A refusal names the rule, the people or court, and the conflicting slot. "Move anyway" appears only for rest, only for organizers, and requires a reason.
- **Windows editor**: per court, add or remove the tournament's time ranges for the day; a conflict names who holds the court and until when.
- **Publish bar**: per category, Publish and Unpublish, with a count of draft changes since last publish.
- **Venue setup**: the tournament create flow and `CourtsView.vue` pick an org venue or create one; courts are listed from the venue.
- Delete `AutoScheduleDialog.vue`, `src/scheduling/useScheduleOrchestrator.ts` and `scheduleCapacityGuard.ts` once the planner replaces them.

## 7. Tests

Tests first. Run only touched suites while iterating; full `npm run pre-pr` before each PR.

**Domain:** new functions; property test that every plan `planSchedulePreview` returns is accepted by `replanCategories`, including the knockout-final-after-feeders case.

**Integration (in-process fake and DynamoDB Local)**
- Transition `3a`: courts keep ids and live state; second run is a no-op; a floor write racing the move loses cleanly and retries.
- Each command: happy path, every conflict code, `If-Match` 412 and 428, idempotent replay returns the stored response and the version does not move.
- Rehearsal A step 2, actions 1 to 6, as one API test. Rehearsal B step 1 as one API test with an `external` or `league` holder.
- Regenerate while a match is on court: its slot and people are fixed.
- Plan copies: after generate, every changed match carries the ledger's `planVer`; a crash between commit and copies is repaired by the next command.
- Public schedule sampled every 200 ms during a regenerate shows all published slots in every sample and never a draft slot.
- Deprecated adapters: the existing partner and schedule tests pass against the ledger.
- `scheduleUpdated` reaches staff only.

**Race suite (CI, required for this slice):** 4 clients on one venue-day, random place, move, regenerate, lock, publish, 200 runs in CI. Invariants after every run: no court overlap, no person overlap, no rest breach without an override, no locked slot moved, no published time changed, no lost update, version rose by exactly one per accepted command.

**Authz matrix:** regenerated; a floor-staff token cannot override rest; an organizer of tournament A cannot write tournament B's slots on a shared venue.

**e2e:** two organizer contexts move two matches into one free slot: one saves, the other sees the re-check banner with the refusal. Preview then apply. Lock survives regenerate. Tablet screenshot of the planner.

## 8. Staging gate (slice exit)

1. Seed the Rehearsal A setup: venue with C1 and C2, tournament windows C1 09:00 to 12:00 and C2 09:00 to 13:00, an external window on C1 12:00 to 13:00.
2. Walk Rehearsal A step 2 on the planner page with two organizer sessions and a public display.
3. Walk Rehearsal B step 1 through the org venue routes (a league screen arrives in slice 5).
4. Confirm slice 0's queued defect is gone: re-planning published matches does not blank public times.
5. Screenshots of the planner, a refusal, the re-check banner and the windows editor go in the PR.

## 9. Calendar checkpoint (after 3c, before any league work)

Harness `scripts/testing/calendar-checkpoint.mjs`, against staging, real handlers. Credentials from environment only.

| Check | How | Pass when |
| --- | --- | --- |
| Simultaneous edits keep every rule | 4 clients, one venue-day, 1,000 randomized runs of moves, regeneration, lock and publish | Every invariant of the race suite holds |
| Staff see no noticeable delay | Time from request sent to confirmed, including one re-check, at one action every 2 to 5 s per client, with two clients editing | p95 under 1 s; a re-check message whenever an edit lost a race |
| Record stays small | `estimateLedgerBytes` and the stored item size at rehearsal size and at 300 matches | Under 100 KB |
| Collisions stay rare | Share of writes that needed a retry at desk pace | Under 5 percent |

Write the JSON results to the PR and the thread. If any check fails, stop and report numbers and options. Do not start slice 5.

## 10. Risks

- **Court move touches every court reader.** PR 3a changes no behaviour so the existing suites catch it. Do not mix it with ledger work.
- **Event routing by venue.** A court or ledger change now fans out to every tournament using the venue. Cache the use items; test a venue shared by two tournaments.
- **Ledger write cost.** Each write costs the item size in write units, about 90 for a 300-match day. Fine at desk pace; the checkpoint measures it.
- **Plan copies can lag the ledger for a moment.** No rule reads them; reconcile runs on every command.
- **Partner API.** Deprecated routes keep their shapes. Run the partner suite in 3b.
- **Venue authz.** Tournament organizers still manage courts through tournament routes. Tightening maintenance to venue staff is a follow-up, not this slice.
- **Review:** verifier pass per PR; security pass for 3a (authz, data move) and 3b (new routes, stream filter).

## 11. Checked on master (1d189c7, after PRs 326, 329, 331, 333, 334)

Confirmed. No need to research these again.

- **Windows.** The domain emits a `window` condition (`packages/domain/src/floor/courts.ts:160`) only when `state.windowsVersion` is set. `Floor.write` in `services/api/src/matches/floor.ts` writes court, person and match conditions and has no `window` branch; the API never sets `windowsVersion`. So booking windows do not gate the floor today. 3b adds the ledger read and the `window` ConditionCheck there.
- **`personIds` is not on every `MatchState`, and must stay that way (planner ruling, 2026-12-01).** `personIds` means "this match holds person claims": `bracket-sync.ts:180` and the floor conditions read it as on the floor. Only floor commands write it. There is **no backfill** in 3a (an earlier draft of this spec asked for one; that was wrong). Generate and conflict checks in 3b resolve people through the registrations, the way `peopleOfRegs` does in `floor.ts`, and the ledger slot stores the result in its own `persons` field. No new field on `MatchState`.
- **Org routes use `/orgs/{orgId}`** (this spec said `/organizations/` before; fixed). `listOrgTournaments` authz: `anyOf [platform:admin, org:admin, org:organizer, partner:read]`, `resource: org:{orgId}`. Venue reads use the same list; venue writes drop `partner:read`.
- **Plan field writers** (all must go through the ledger after 3b): `services/api/src/matches/scheduling.ts:182` (generate), `services/api/src/matches/schedule.ts` (`rescheduleMatch`, clear, publish), `services/api/src/matches/queue.ts:90` (delay shift). Readers only: projector serializers, `my-matches.ts`, broadcaster, `listCourtMatches`. Migration writers: `services/migrate/src/transform/brackets.ts`, `reverse-delta.ts`.
- **Court keys.** Court item is `TOURN#t / COURT#c` (`services/api/src/data/keys.ts:144`). External-ref claims live in `ORG#o#XREF` and name the court id, not its key. Keep court ids unchanged in 3a and the claims still resolve.

## 12. Out of scope

League season, session and fixtures (slice 5). Result corrections (slice 4). Venue staff roles. Multi-venue tournaments. Rest across midnight.
