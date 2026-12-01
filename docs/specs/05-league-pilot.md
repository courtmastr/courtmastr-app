# Spec 05: Slice 5, league pilot (staffed rotating doubles)

Planner spec for the builder. Base: `master` at ad1cb44 or later (slice 4 server PR 341 and ledger store PR 342 merged).
Read first: `packages/domain/src/league/league.ts` and `packages/domain/test/rehearsalB.test.ts` (rules, merged in slice 1), `docs/architecture/aws/COMPETITION_CORE.md` ("Slice 5: league pilot", "Slice 4 as built"), and Rehearsal B in the proposal file.
Facts were read on `master` at ad1cb44 on 2026-12-01. There is no league code in the API, the SPA or the mobile app today.

**Start order.** PR 5a-1 needs nothing from slice 3b and can start now. PR 5a-2 needs the ledger commands (3b-2) and the floor window condition (3b-4).

## 1. Goal

One league night runs end to end: enrol people, take attendance one person at a time, lock the lineup, publish three rotating-doubles rounds per group of four onto a court the league holds, score them, correct one, close the session, and read individual standings for the session and the season.

Done when Rehearsal B passes on staging at one commit. The calendar checkpoint of spec 03 must have passed first.

## 2. Design decisions (made here, do not reopen)

The pilot reuses the tournament machinery. Nothing below adds a second floor, scoring or result path.

1. **A league is a tournament record with `kind: 'league'`** (absent means tournament). It lives at `TOURN#<leagueId>`. Staff roles, roster, attendance, venue, ledger, floor, scoring, results, realtime and the mobile app all work on it unchanged. Its ledger owner token is `t:<leagueId>`; the `l:` token of spec 03 section 4.1 stays reserved and unused.
2. **Enrolment is the roster.** An enrolled person is a tournament player (`createTournamentPlayer`). No registration and no fee in the pilot.
3. **Session item:** `TOURN#l / SESSION#<s>`, type `LeagueSession`. Fields: the domain `LeagueSession` (`state, lineup, counter, snapshots, reopenReasons`) plus `name, day, startAt, endAt, categoryId, rules, lockedAt, closedAt, ver`. This replaces the `LEAGUE#l / SESSION#s` key in the design doc.
4. **Each session owns one hidden category** with the new format `league_session`, created with the session. Its fixtures are matches in that category's bracket scope. The category's `scoringConfig` is **copied from the league settings at lineup lock**, so a later change to the league's rules does not touch a locked session.
5. **A fixture is a one-match stage.** Publish creates, per fixture, two doubles registrations (the two pairs, `source: 'league_fixture'`, status `approved`) and one `single_elimination` stage of those two, named `fx-<s>-G<g>-R<r>`. brackets-manager then gives a normal match with no downstream. Every existing command works on it: assign, call, start, score, complete, walkover, correct, reset. The category scope already holds two stages for pool plus knockout, so several stages per scope is a supported shape.
6. **Fixture key** is `<s>-G<g>-R<r>` (the API `Id` pattern has no `#`), stored on the `MatchState` as `fixtureKey` with `group` and `round`. Publish is idempotent by stage name inside the scope lock: a stage that exists is kept, never recreated.
7. **Fixture-side registrations are hidden** from registration lists, counts, fees, reports and check-in lists. Filter on `source: 'league_fixture'` in one shared predicate and use it at each list site.
8. **Results use the slice 4 commands as they are.** One hook: when the match's category is `league_session`, the finalise, correct and reset transactions add `Update SESSION SET counter = counter + 1` with `state = :locked`. A failed condition is `409 SESSION_CLOSED` (closed) or `409 LINEUP_NOT_LOCKED` (open). Put the hook in `completeInScope`, `correctMatchResult` and `resetMatch` through one helper in the new `services/api/src/league/session.ts`.
9. **Standings are computed on read** with `leagueStandings`. People come from the fixture-side registrations. Results come from the session's `MatchState`s (the derived copy of the current official revision, spec 04 decision 3), mapped to the `ResultRevision` shape the function takes. No stored counters. A closed session answers from its latest snapshot; the season sums closed sessions with `seasonStandings`.
10. **Routes hang under the tournament**, `resource: tournament:{tournamentId}`, so authz needs no new resource kind. Writes: `platform:admin, org:admin, tournament:organizer`. Reads add `tournament:scorekeeper, tournament:checkin`. This replaces the `/leagues/{l}/...` paths and `org:organizer` of the design doc.
11. **Courts and time come from spec 03.** The league books its window with the existing venue-day routes. Publish places slots through the ledger store, so another holder's window, a person's overlap in any competition at the venue, and rest are refused by rules that already exist. The league adds no placement rule.
12. **Late arrivals are derived, never stored by the server (planner ruling, 2026-12-01, PR 345).** Attendance stays one item per person per day and the desk stores `present` as given. A person is **late for a session** when they are present, not in that session's lineup, and their attendance was recorded after that session's `lockedAt`. The session read shows them under `standby` with `late: true`. Because the stored value stays `present`, the same person can be locked into a later session that day. Staff may still set `late` or `standby` by hand; that is a staff statement and blocks a lock until they set `present` again.
12a. **Close refuses while a fixture is in play (planner ruling, 2026-12-01, PR 345).** A fixture that is called, on a court or in progress blocks the close with `409 FIXTURES_IN_PLAY` and its match ids: a closed session would strand it holding a court and people. A fixture that never started does not block; it counts for nobody. The close transaction adds a `ConditionCheck ver = :read` on every fixture `MatchState` that is not final, so a start that lands in between fails the close. After close, assign, call and start on that session's fixtures answer `409 SESSION_CLOSED` (same helper as the result hook).
13. **Bibs are off** for a league (`bibsEnabled: false` set at creation).
14. **Live scores, displays and public pages** work as for a tournament. A public league page is out of scope; public standings are in 5c.

## 3. Contract (OpenAPI first)

Edit `api/openapi.yaml`, then `npm run api:lint` and `npm run api:gen`.

| Operation | Route | Notes |
|---|---|---|
| `createTournament` | existing | Body gains `kind?: 'tournament' \| 'league'`. `Tournament` gains `kind` |
| `listLeagueSessions`, `createLeagueSession` | `GET`, `POST /tournaments/{t}/league-sessions` | Create body `{name, day, startAt, endAt}`. `409 NOT_A_LEAGUE` on a tournament |
| `getLeagueSession` | `GET .../league-sessions/{s}` | `LeagueSessionDetail`: session, `lineup[]` with names, `standby[]`, `enrolledNotPresent[]`, `fixtures[]`, `incomplete[]`, `pendingResults` count |
| `lockLeagueLineup` | `POST .../league-sessions/{s}/lineup` | `{personIds}` in order, `If-Match` session `ver`. `409 NOT_PRESENT {personIds}`, `409 DUPLICATE_PERSON {personIds}`, `409 LINEUP_LOCKED` |
| `publishLeagueFixtures` | `POST .../league-sessions/{s}/fixtures` | `{courtIds, startAt, fixtureMinutes, gapMinutes}` + ledger `If-Match`. `{fixtures, incomplete}`. `409 LINEUP_NOT_LOCKED`; ledger refusals pass through (`OUTSIDE_WINDOW`, `PLAYER_OVERLAP`, `COURT_OVERLAP`) |
| `closeLeagueSession` | `POST .../league-sessions/{s}/close` | `{expectedCounter}`. `409 STALE_COUNTER {counter}`, `409 ALREADY_CLOSED`, `409 FIXTURES_IN_PLAY {matchIds}` |
| `reopenLeagueSession` | `POST .../league-sessions/{s}/reopen` | `{reason}`. `409 NOT_CLOSED`, `422 REASON_REQUIRED` |
| `getLeagueStandings` | `GET /tournaments/{t}/league-standings?sessionId=` | With `sessionId`: that session. Without: the season. `{rows: [{personId, name, played, won, pointsFor, pointsAgainst, pointsDifference, rank}], source: 'live' \| 'snapshot'}` |

Schemas: `LeagueSession` (`id, name, day, startAt, endAt, state, counter, lineup, snapshotCount, reopenReasons, version`), `LeagueFixture` (`fixtureKey, matchId, group, round, sideA, sideB` with person ids and names, `courtId?, plannedStartAt?, status, incomplete`). `Match` gains `fixtureKey?`, `group?`. `CategoryFormat` gains `league_session`. Every mutation takes `Idempotency-Key`.

`league_session` must be handled where the format is switched on: `services/api/src/matches/bracket-service.ts`, `standings.ts`, `level-service.ts`, `services/api/src/handlers/reports/getTournamentSummary.ts`, `services/projector/src/serializers.ts`. Generating, deleting or levelling a `league_session` category through the tournament bracket routes answers `409 LEAGUE_CATEGORY`.

## 4. Pull requests

### 5a-1. Sessions, lineup, close and standings (start now)

- Contract rows above except `publishLeagueFixtures`.
- `services/api/src/league/session.ts`: repo for the session item; `createSession` (session plus hidden category in one transaction); `lockLineup` (domain `lockLineup`; the write has `state = :open` and one `ConditionCheck` per person on `TOURN#l / ATT#<day>#<p>` with a present disposition; it copies the league scoring settings onto the category and the session); `closeSession` (computes standings, domain `closeSession`, condition `counter = :read AND state = :locked`, stores the snapshot in the same write); `reopenSession`; the result hook of decision 8.
- `services/api/src/league/standings.ts`: decision 9.
- Attendance: no automatic `late` write (decision 12). Remove `arrivesLate`'s write path; keep it as a pure read helper per session, comparing the attendance `recordedAt` with that session's `lockedAt`.
- A test-only helper creates fixtures without the ledger (decision 5 without slots), so results, close and standings are testable before 3b-2 lands. Move it into `publishLeagueFixtures` in 5a-2.
- **First task, one hour limit:** prove decision 5 on the in-process fake. Create two one-match stages in one category scope, complete one, correct it, reset it. If brackets-manager or `syncMatchStates` refuses, stop and report to the planner with the error; do not build a second engine path.

### 5a-2. Publish onto the ledger (after 3b-2 and 3b-4)

- Ruling 2026-12-01: add `categoryId` to the `session` object of `listMyLeagueSessions` items (the session's hidden category). Additive. The player app matches fixtures from `listMyMatches` on it and stops matching on `categoryName == session.name`.

- `publishLeagueFixtures`: `rotatingDoublesFixtures(sessionId, lineup)`, `checkFixturesAgainstLineup`, create missing fixtures (decisions 5 and 6), then place one slot per fixture through the ledger store. Round r of every group starts at `startAt + (r - 1) * (fixtureMinutes + gapMinutes)`; groups spread across `courtIds` in order. One ledger write for all slots. If the ledger refuses, no fixture is created.
- Leftover people (fewer than four) come back as `incomplete` and get no fixture.
- Changing a fixture's people is not offered; a direct attempt through the registration routes on a `league_fixture` registration is `409 NOT_IN_LINEUP` when the person is outside the lineup, and `409 LEAGUE_CATEGORY` otherwise.

### 5b. Staff screens

- `src/features/league/` with `LeagueHomeView.vue` (sessions list, season table), `LeagueSessionView.vue` (one page, four panels in this order: Attendance, Lineup, Fixtures, Results and close). Store `src/stores/league.ts`. Routes `/tournaments/:tournamentId/league` and `/league/sessions/:sessionId`.
- A tournament with `kind: 'league'` opens on the league home; hide Categories, Brackets, Registrations and Bibs in its navigation. Match Control, Schedule, Scoring and Check-in stay.
- Attendance panel reuses the person check-in components from spec 02 PR B.
- Lineup panel: present people in arrival order, drag to reorder, groups of four drawn as the list is ordered, leftover shown as "No fixtures (needs four)". Lock asks once. A `NOT_PRESENT` answer names the people.
- Fixtures panel: rounds as columns, groups as rows, each cell both pairs, court, time and status. Publish form: courts, start time, minutes per fixture, gap. A ledger refusal shows the holder and until when.
- Close panel: pending results count, live table, Close button sending the counter it read. `STALE_COUNTER` shows "A result just changed. Check the table and close again." Reopen asks for a reason. Snapshot history list. Close is disabled with the list of courts while a fixture is in play. Unplayed fixtures show a warning with the count ("3 fixtures were not played and count for nobody") and need one confirm.
- Create flow: "New league" on the org page creates the tournament with `kind: 'league'`.

### 5c. Re-lock, withdrawal, player view, public table

- **Re-lock** (Rehearsal B step 3.4; planner ruling 2026-12-01). `unlockLeagueLineup` (`DELETE .../league-sessions/{s}/lineup`) is allowed whenever the session is locked, except while a fixture is called, on a court or in progress (`409 FIXTURES_IN_PLAY {matchIds}`): a result cannot be recorded while the session is open, so play must not be stranded. Add `unlockLineup` to the domain (locked to open, counter unchanged). Locking again and publishing keeps every started or final fixture and replaces the others in place by fixture key. The new lock is refused with `409 FIXTURE_STARTED {fixtureKeys}` when a started or final fixture would get different pairs under the new lineup.
- **Withdrawal** (step 3.5; planner ruling 2026-12-01). `incomplete` is derived on read, not stored: a fixture that is not final and not in progress is incomplete while any of its four people has attendance `withdrawn` or `absent` for the day. It counts for nobody. Assign, call and start on it answer `409 FIXTURE_INCOMPLETE {personIds}`, with no override. Setting the person `present` again makes it playable again. Nothing is regenerated.
- **Player view** (planner ruling 2026-12-01). `listMyMatches` already returns fixtures as matches, but a standby player has no fixture and a roster-only player has no registration. So add `listMyLeagueSessions`, `GET /me/league-sessions`, signed-in user only, self only: sessions that are today's, or open or locked, in leagues where the caller's linked player is on the roster. Items: `{tournament: MyMatchTournament, session: {id, name, day, state}, inLineup, standby, late}`. No other player's data. The mobile player home shows "Standby, no fixtures" from it. Do not add `leagueSession` to `listMyMatches`.
- **Public standings:** the projector writes `league-standings.json` (names and numbers only) for a league; a small table on the public page.

## 5. Tests

Integration (`services/api/test/league.test.ts`, in-process fake). Follow Rehearsal B by number:

- Step 2: publish before lock is `LINEUP_NOT_LOCKED`; lock naming an absent person is `NOT_PRESENT` with that person; lock stores four in order; changing league scoring to 15 after lock leaves the session at 21; attendance after lock is `late` and no fixture changes.
- Step 3 (5a-2): three fixtures with the pairs Ana and Ben v Cal and Dee, Ana and Cal v Ben and Dee, Ana and Dee v Ben and Cal, on the held court at the three times; same key returns the stored response; a new key yields the same three ids; a person with a tournament slot at the same time is refused with `PLAYER_OVERLAP` naming the match.
- Step 4: assign to a court the league does not hold is refused (3b-4); rest refusal then acceptance; the standings table Ana 2 +7, Ben 2 +5, Cal 2 -1, Dee 0 -11; finalise retry rules; a player cannot finalise; 21-20 is refused.
- Step 5: correction then close gives snapshot 1 with Ana 3 +11, Ben 1 +1, Cal 1 -5, Dee 1 -7; close then correction is `SESSION_CLOSED`, reopen with a reason, correct, close again gives snapshot 2 and keeps snapshot 1; the season shows Ana on three wins; retry rules for correction and close.
- Hidden registrations do not appear in registration lists, counts or the summary report.
- A `league_session` category refuses the bracket routes.

Races (`services/api/test/league-races.test.ts`, 10 runs per PR): attendance with lock (never a lock that drops someone recorded before it); two publishes (three fixtures); correction with close (never a snapshot that disagrees with the results); two closes (one snapshot); league and tournament booking the same court (one wins, the other names the winner).

SPA unit: lineup grouping and leftover; close with a stale counter; publish refusal text.

## 6. Staging gate (slice exit)

Run Rehearsal B on staging as written, with the tournament of Rehearsal A holding the first court. Record the commit, each step's result, the standings tables and any gap. Check on a phone: a lineup player sees court, round, partner and opponents; the late arrival sees standby. If any step fails, fix or roll back before slice 7.

## 7. Risks

- **One-match stages: proven on the fake (builder, 2026-12-01).** `addFixtureStage` in `bracket-service.ts` is idempotent by stage name; complete, correct and reset work with no downstream effect. A fresh fixture match reads `scheduled` (the server's `ready` means on a court); nothing in this spec depends on `ready`. Original note: decision 5 leans on brackets-manager accepting a two-entry single elimination stage many times in one scope. The first task of 5a-1 proves it. The scope limit is 200 matches, which is 66 groups.
- **Hidden registrations leak** into a count or a report. One predicate, one test per list site.
- **Three registrations per person per session** feed person-keyed code only. Anything still keyed on registrations (legacy stats) will count a person three times. Exclude `league_fixture` registrations from player stats until slice 7.
- **League as a tournament** will not fit seasons with divisions or team leagues. That is accepted for the pilot; the session and fixture items do not depend on it.

## 8. Out of scope

Team leagues, divisions, promotion. Self-reported scores. Fees and registration for leagues. Substitutes inside a fixture. Bibs. A public league home page. Billing.
