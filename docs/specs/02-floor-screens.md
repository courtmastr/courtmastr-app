# Spec 02: Slice 2 screens (people on the floor)

Planner spec for the builder. Base: `master` with PR 326 (slice 2a, server) and spec 01 (live scores) merged.
Facts were read on PR 326's branch on 2026-11-30 and checked again on `master` at 1d189c7 on 2026-12-01. Section 9 lists what was confirmed.

## 1. Goal

Rehearsal A steps 1 and 3 (proposal file, "Step 1: check-in and bibs" and "Step 3: live court assignment and Call to Court") pass on staging, driven only through screens. Two staff sessions and the public display agree within 3 seconds of each action, without a manual refresh.

Ship as two PRs so each review stays small:

- **PR A:** Match Control with Call to Court, status bands, blockers by name, next-up board, mobile "on deck".
- **PR B:** One-person, all-divisions check-in at the desk, and kiosk check-in by name.

## 2. What the server already gives (PR 326)

| Need | Route | Notes |
| --- | --- | --- |
| Board: per court current and on-deck match, waiting queue with blockers | `GET /tournaments/{t}/court-board` (`CourtBoard`) | `courtQueue.fetchCourtBoard` exists; no screen renders it yet |
| Call, replace, undo | `POST`, `PUT`, `DELETE /tournaments/{t}/courts/{courtId}/call` (`CourtCallRequest {matchId, override?: {reason}}`) | No screen calls them |
| Blockers | `AssignmentBlocker {code, soft, personName, courtName, conflictingMatchId, nextFreeAt}` | `soft: true` only for `REST_TIME`, `NOT_CHECKED_IN` |
| Attendance per person per day | `PUT /tournaments/{t}/players/{playerId}/attendance` (`present, late, absent, standby, withdrawn`) | No screen calls it |
| One bib per person | `POST`, `PUT`, `DELETE /tournaments/{t}/players/{playerId}/bib` | `registrations.ts:403` calls `POST` only |
| Kiosk search and submit | `/tournaments/{t}/kiosk/check-in-candidates`, `/kiosk/self-check-ins` (`volunteer:kiosk`, 30 per minute) | `SelfCheckInView.vue` already unlocks with the check-in PIN in kiosk mode |
| Court and match fields | `Court.onDeckMatchId`, `Court.onDeckCalledAt`; `Match.calledAt`, `Match.calledCourtId` | |
| Public board | `PublicCourtBoard.courts[].onDeckMatch`, `calledAt` | In the CDN read model |

Server rules the screens must respect, not re-implement: hard blockers cannot be overridden by anyone; soft blockers need an organizer and `override.reason`; `force` without a reason answers 422; starting a match always runs the checks.

## 3. Contract changes (OpenAPI first)

Small, additive. Edit `api/openapi.yaml`, run `npm run api:lint` and `npm run api:gen`, commit generated output.

1. **`CourtUpdatedEvent`**: add optional `onDeckMatch` (`Match` or `PublicMatch` or null) and `calledAt` (date-time or null). Broadcaster fills them for staff and public bodies (`services/realtime/src/events.ts` from spec 01). Without this the next-up board waits for a poll.
2. **New envelope type `attendanceUpdated`** on `tournament/{t}`, staff and volunteer connections only, never public tickets: `{tournamentId, playerId, personId, dateKey, disposition, bib: integer|null, version}`. Add `AttendanceUpdatedEvent` schema, add the type to `WsEnvelope.type`, `EnvelopeType`, the `x-websocket` event list, and `parseEnvelope` in `packages/api-client/src/realtime.ts`.
   - Broadcaster: add the attendance and bib item types to `BROADCAST_TYPES` and to `local.stream_filters.broadcaster` in Terraform. A test must prove a public-ticket subscriber receives nothing for these.
3. **Roster read for the desk.** The desk needs, per person: name, today's attendance, bib, and every entry with partner and partner presence. If `listTournamentPlayers` does not return `attendance` and `bib` per player, add them as optional fields with an `include=attendance,bib` query parameter. Do not build this from N calls.
5. **`bibsEnabled`** tournament setting and `BIBS_DISABLED` (section 5.5). The kiosk submit response gains `bib: integer | null`.
4. **`Match.calledCourtName`** (string or null), only if `courtName` is not filled for a called match that has no `courtId` yet. The mobile "On deck, Court 1" line needs it.

No DynamoDB key changes expected. If item 3 needs a new access pattern, stop and message the planner thread.

## 4. PR A: Match Control and Call to Court

Load `ui-ux-pro-max` and `coding-patterns` first. Vuetify only. Names through `useParticipantResolver()`.

### 4.1 Store: `src/stores/courtQueue.ts`

- State `board: Schema<'CourtBoard'> | null`, `boardLoading`, `boardError`.
- `loadBoard(tournamentId)`: wraps `fetchCourtBoard`; a load already in flight is joined.
- `callToCourt(tournamentId, courtId, matchId, override?)` posts; `replaceCall(...)` puts; `undoCall(tournamentId, courtId)` deletes. Use the same `req.header` idempotency and If-Match pattern as `assignMatch` in this file. Apply the returned `court` and `match`, then `loadBoard`.
- `startCalled(tournamentId, matchId)`: start a called match from the card (existing `startMatch` route).
- Realtime: on staff `courtUpdated` or `matchUpdated` for this tournament, `loadBoard` debounced 150 ms. Point events update the score in place and do not reload the board.
- On 412: reload the board and surface "This court changed. Check and try again." No silent retry (review defect: "stale writes are retried silently").
- Blocker text lives in one pure function `blockerText(b): string` in `src/features/tournaments/utils/blockerText.ts`:

| Code | Text |
| --- | --- |
| `PLAYER_BUSY`, `PERSON_ON_COURT` | "{personName} is on {courtName}" |
| `REST_TIME` | "{personName} is resting until {HH:mm}" |
| `NOT_CHECKED_IN` | "{personName} is not checked in" |
| `PARTICIPANT_MISSING` | "Waiting for an opponent" |
| `COURT_BUSY` | "{courtName} is in use" |
| `COURT_MAINTENANCE` | "{courtName} is closed" |
| `ON_DECK_TAKEN` | "{courtName} already has a match on deck" |
| `WRONG_STATE` | "This match cannot go on court now" |

  Never show an id. A missing name falls back to "A player".

### 4.2 `CourtCard.vue` (status band and on-deck row)

- A coloured band down the left edge, 6 px, plus a text label. Colour is never the only signal.

| State | Rule | Band | Label |
| --- | --- | --- | --- |
| Closed | `court.status` maintenance | warning | CLOSED |
| Live | `currentMatch` in progress | success | LIVE |
| Ready | `currentMatch` assigned, not started | info | READY |
| Called | no `currentMatch`, has `onDeckMatch` | amber (`warning-darken`, check contrast with `scripts/testing/contrast-scan.mjs`) | CALLED |
| Free | none of the above | grey | FREE |

- On-deck row under the current match: both sides' names, "Called mm:ss ago" ticking from `calledAt`, buttons **Undo** and **Replace**.
- No on-deck match: button **Call next** opens the picker (4.4) for that court.
- Called state on a free court: primary button **Start** calls `startCalled`.
- When the current match completes and a match was on deck, the card shows that match as the only action. No picker.
- New emits: `call`, `undo-call`, `replace-call`, `start`. Keep `assign`, `score`, `release`. `readOnly` hides all buttons.
- Minimum card size: 280 px wide, 160 px tall.

### 4.3 `CourtGrid.vue` and `MatchControlView.vue` (layout)

- Grid: `repeat(auto-fill, minmax(280px, 1fr))`. Review defect: cards shrank to 64 px at tablet width. Check at 768, 1024, 1280.
- Command view order: court grid first, waiting queue second, everything else below. No tile row above the courts.
- Feed both from `courtQueue.board`. Delete the client-side derivation of "which match is on which court" in `MatchControlView.vue` once the board drives it. The view is 2,797 lines: move the court and queue logic into `src/features/tournaments/composables/useCourtBoard.ts`; do not grow the view.

### 4.4 Waiting queue (`ReadyQueue.vue`) and call picker

- One row per `board.waiting[]` item, in server order. Each row: match label, names, blocker chips from `blockerText`.
- Row actions: **Call to court** (menu of courts without an on-deck match) and **Assign** (existing dialog).
- Any hard blocker disables both, with the blocker text as the reason.
- Only soft blockers: organizers see **Override**. It opens a dialog with a required reason (1 to 500 characters) and sends `override.reason`. Floor staff (scorekeeper role) do not see the button. A 403 shows "Only an organizer can override this."
- Remove the "Assign Anyway (Admin)" path in `AssignCourtDialog.vue` for hard blockers.
- Queue count badge on the Match Control tab: waiting matches with no blocker.

### 4.5 Next-up board (public and TV)

Any edit under `src/features/public/` loads `public-page-polish` first.

- `PublicScheduleView.vue` display mode and `OverlayBoardView.vue`: add a **Called** section above upcoming matches. One card per court with an `onDeckMatch`: "Report to {court}", both sides' names, "Called m min ago". Add a wall clock in the tournament timezone.
- Same band colours as 4.2, from shared tokens in `src/styles/variables.scss`.
- Fix two review defects on the schedule display: white panels on the dark page, and "No upcoming matches" while matches are listed. Upcoming must come from the schedule model, not from planned court times only.
- `src/stores/publicLivePatch.ts` `patchCourts`: apply `onDeckMatch` and `calledAt` from the public `courtUpdated` event.
- Phone width: the called cards stack; no horizontal scroll at 360 px.

### 4.6 Mobile player view (`apps/mobile`)

- `logic/myMatches.ts` and `components/MatchCard.vue`: "On deck, {court}" when `match.calledCourtId` is set and the match has not started. "On court, {court}" when in progress. A withdrawn call returns the card to its waiting text.
- Data arrives through the spec 01 refetch of `/me/matches` on `matchUpdated`.
- Push: the rehearsal expects one alert per call, one per withdrawal, none on a same-key retry. That is server work from PR 326. Verify it in the walkthrough; if it is missing, message the planner thread. Do not add it in this PR.

## 5. PR B: check-in

### 5.1 Store: `src/stores/registrations.ts` (or a new `src/stores/attendance.ts` if the file passes 700 lines)

- `roster`: one record per person from the read in section 3.3.
- `checkInPerson(tournamentId, playerId)`: `PUT attendance {disposition: 'present'}`, then `POST bib {}` when the person has no bib. Both are idempotent; a second desk gets the existing bib back and shows it.
- `setAttendance(tournamentId, playerId, disposition)`, `changeBib`, `releaseBib`.
- Subscribe to `attendanceUpdated` and patch the roster by `playerId` when `version` is higher. This is the two-desk fix.
- Remove front-desk calls to the per-registration check-in routes once the desk uses these. Keep the routes; the partner API still uses them.

### 5.2 `FrontDeskCheckInView.vue` (keep the rapid screen)

- The list is per person. Row: name, bib, entries summary such as "2 of 2 ready" or, for a pair, "1 of 2 here, waiting for Lee".
- One action per row: **Check in**. Keyboard fast lane stays (`useActiveIndexNavigation`).
- Typing or scanning a bib number resolves to the person and opens the dialog.
- Search by name stays; results are people, not entries.

### 5.3 New `PersonCheckInDialog.vue` (one person, all divisions)

`src/features/checkin/components/PersonCheckInDialog.vue`.

- Header: name, bib with **Change** and **Release**, today's status.
- Body: every entry the person has in this tournament. Per entry: category, partner, partner presence, ready or not and why.
- Status control: Present, Late, Absent, Standby, Withdrawn. Only Present makes an entry ready (ruling from slice 1).
- Undo check-in:
  - Person on court: server refuses. Show "{name} is on {court} in {match}. Finish or remove that match first."
  - Person on deck: server withdraws the call. Show "The call to {court} was withdrawn."
  - The bib stays with the person.

### 5.4 Kiosk (`SelfCheckInView.vue`, `useSelfCheckIn.ts`)

- Keep the PIN unlock in kiosk mode and the name search.
- A search result is a person. The confirm step lists all of that person's entries for today, with partners.
- One tap checks the person in for the day.
- Show the search only after 2 typed characters; show at most 8 results; never show contact details or bib numbers of other people.
- On 429 show "Please wait a moment or ask at the desk."
- **The kiosk assigns the bib** (RamC, 2026-11-30). `submitSelfCheckIn` claims the next free bib on the server in the same request, using the same claim function as the desk, and returns it. The kiosk session gets no access to the bib routes. The done screen shows "Your bib is 12".

### 5.5 Bibs are optional per tournament (RamC, 2026-11-30)

- New tournament setting `bibsEnabled: boolean`. Absent means on, so existing tournaments keep their bibs. Add it to both settings schemas next to `requireCheckIn`, and to `TournamentSettingsView.vue` as "Use bib numbers".
- When off, the server refuses `claimPlayerBib` and `changePlayerBib` with `409 BIBS_DISABLED`, and check-in (desk and kiosk) claims nothing. `releasePlayerBib` still works.
- When off, the screens hide every bib element: the desk column, bib search and scan, the dialog's bib header, the kiosk bib line, bib on court cards and public pages. `checkInPerson` skips the bib call.
- Turning it off keeps existing claims but hides them. Turning it back on shows them again.
- The roster read (section 3.3) returns `bib` only when on.

## 6. Tests

Tests first. While iterating, run only the touched suites.

**Unit (Vitest)**
- `blockerText`: every code, missing names, time formatting in the tournament timezone.
- `CourtCard`: each of the five states renders its label and band class; on-deck row timer; buttons per state; `readOnly` hides them.
- `useCourtBoard`: board to cards and queue mapping; debounce; 412 path reloads and reports.
- `courtQueue`: call, replace, undo send the right verb, body, idempotency key and If-Match.
- `ReadyQueue`: hard blocker disables; soft blocker shows Override for organizer only; override sends the reason.
- `PersonCheckInDialog`: entries list, partner presence text, undo messages for on-court and on-deck.
- Roster store: `checkInPerson` calls attendance then bib once; `attendanceUpdated` with a lower version is ignored.
- `publicLivePatch.patchCourts` with `onDeckMatch`.

**Realtime and API**
- `attendanceUpdated` reaches staff and volunteer subscribers and never a public ticket.
- `courtUpdated` carries `onDeckMatch` and `calledAt`; the public body validates against the public schemas.
- Authz matrix regenerated for any new query parameter.

**e2e (Playwright, local API, two browser contexts)**
- `e2e/p0-call-to-court.spec.ts`: rehearsal step 3 actions 1 to 3 and the failure cases. Second context and the public display show each change within 3 s. Never two matches on deck.
- Two staff call different matches to one court: one succeeds, the other sees the readable refusal.
- Rest breach: floor staff cannot override; organizer can with a reason; the audit entry holds the reason.
- `e2e/p0-front-desk-checkin.spec.ts` (update): rehearsal step 1 actions 1 to 4. Second desk sees Sam's existing bib. "1 of 2 here" shows until the partner checks in.
- `e2e/p0-self-checkin-kiosk.spec.ts` (update): by-name check-in covers all entries and shows the assigned bib; a second kiosk check-in of the same person shows the same bib.
- Bibs off: desk and kiosk check-in claim nothing and show no bib element; the bib routes answer `BIBS_DISABLED`. API test: kiosk and desk racing for the next bib get two different numbers.
- Layout: screenshot Match Control at 768, 1024, 1280; assert no court card under 280 by 160.

**Build gate:** `npm run pre-pr`, then `npm run build` and `npm run build:log`.

## 7. Staging gate (slice exit)

Walk with two staff sessions, one public display and one phone on staging.

1. Rehearsal A step 1, all four actions, both failure cases, the player view lines.
2. Rehearsal A step 3, all five actions and the player view lines.
3. Time each action to the second session and the public display. Pass under 3 s.
4. Start a match on a court from the app. Slice 0 could not reach this from a screen; it must work now.
5. Confirm the queued slice 0 defects are gone: no admin override for a player in two places; refusals show names, not ids.
6. Screenshots of Match Control at tablet width, the next-up board, the dialog and the kiosk go in the PR.

If staging fails, fix or roll back before slice 3 starts.

## 8. Risks

- **Match Control size.** A 2,797-line view. Extract, do not add. Keep schedule mode untouched; slice 3 replaces it.
- **Two sources of truth.** If the board and the match store disagree, the board wins for court and queue; the match store wins for scores.
- **Attendance events carry names of who is present.** Staff channel only. The security pass must check the public path.
- **Demo data.** Staging lacks a player in two categories and a rest case. Seed the Rehearsal A cast (Pat, Lee, Quinn, Rae, Sam, Tao, Uma, Vic, Wen) into a staging demo tournament before the walk.
- **Review:** one verifier pass per PR. Security pass for PR B and for the realtime change (new event type, stream filter).
- **Race test:** screens only, so not required, unless section 3.3 adds a write.

## 9. Checked on master (1d189c7, after PRs 326, 329, 331, 333, 334)

Confirmed. No need to research these again.

- `CourtBoard`, `CourtCallRequest`, `CourtCallResult`, `AssignmentBlocker`, `FloorOverride` match this spec.
- `CourtBoard.courts[]` already carries `onDeckMatch` and `calledAt`. `CourtUpdatedEvent` does not (only `tournamentId, courtId, court, currentMatch`). Contract add 1 in section 3 is still needed. The emit point is `services/realtime/src/broadcaster.ts` (`type: 'courtUpdated'`); bodies go in `services/realtime/src/events.ts`.
- Attendance `present` does **not** claim a bib (`services/api/src/workspace/attendance.ts` has no bib code). The desk keeps its second call (`claimPlayerBib`). The kiosk bib assign in `submitSelfCheckIn` is new work.
- `submitSelfCheckIn` is addressed by registration, but it writes through `writePresence`, which records person attendance (`recordAttendance`). So a kiosk check-in already counts for every entry of that person. Only the by-name search and the bib assign are new.
- Stream filter item types: `'Attendance'`, `'Bib'`, `'PersonBib'`.
- A call already writes in-app notifications (`notifyCall` in `services/api/src/matches/court-calls.ts`, deduped by a `CallNotice` item). Withdrawal writes none. Do not add a second call notification.
- `listTournamentPlayers` has no `include` parameter. Contract add 3 is still needed.
- Legacy live matches can lack `personIds`. PRs 333 and 334 made `services/api/src/matches/floor.ts` count the people of a live match's registrations as busy. Blockers shown on Match Control must come from the server's `AssignmentBlocker` list, never from a client-side person check.
- PR 331: auto-assign waits for the page-load floor repair. `useCourtBoard.ts` must keep that order (repair, then load board, then auto-assign).
- `src/stores/publicLivePatch.ts` arrives with spec 01 clients (PR 332). If PR 332 is not merged when this slice starts, branch from it.

## 10. Out of scope

Schedule planner and venue calendar (spec 03). Result corrections (slice 4). Theme pass (slice 6). Email or SMS alerts.
