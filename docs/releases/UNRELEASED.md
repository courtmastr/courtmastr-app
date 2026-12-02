# Unreleased Draft

- Status: draft
- Package version: `1.1.0`
- Draft date: 2026-03-28

## Summary

This draft captures the known work that exists after the latest recorded production deploy. It is not a release note yet because the next semantic version has not been chosen in `package.json`.

## Highlights

- `origin/master` contains post-deploy branding polish that has been pushed but is not recorded as deployed.
- Local `master` contains a large unreleased stack including:
  - global players and organization platform
  - org dashboard, org profile, and org public home
  - player directory, search, and profile flows
  - super admin platform
  - event center redesign
  - match control redesign
  - SmartBracketView redesign
  - live scoring view and release-gate hardening
- Result corrections: the dialog shows the winner the scores decide instead of a winner override that did nothing, and refuses a correction that changes no score (the API answers 422 NO_CHANGE). A quick-reason chip and the typed audit note are saved as "Chip: note" instead of running together.
- A player in a match that is live on a court can no longer be put on a second court, by hand or by auto-assign, even when that match was placed before person claims existed (slice 2a). Match Control also waits for the floor repair before it auto-assigns.
- Live scores on screens (spec 01 clients): the public page, TV board and OBS overlays take score pushes over a WebSocket when the tournament has live scores or the screen opens a venue display link, and catch up after a dropped connection. Organizers create and revoke venue display links on the Overlay Links page (2 free per tournament). Tournament settings show the live scores plan, and super admins switch live scores per org. The mobile app pushes scores for your own live matches, up to three tournaments, and closes the connection in the background.
- Schedule planner (spec 03): organizers plan one venue day on a new Planner page (linked from Match Control). Preview draws the plan on the grid as ghosts with what could not be planned and why; Apply saves it as a draft. The grid shows each match where the venue calendar has it, a lock per match, published and draft styling, other groups' court time hatched with their name, time outside the tournament's own court windows greyed, and a marker on matches where a player is booked twice.
- Match Control no longer has its own schedule view (All Matches, per-match schedule, publish-now, drag to move). Draft times live on the Planner page, which now also exports the day to Excel; the categories page's "View draft schedule" opens the Planner.
- Planner moves: each match on the planner grid has a Move button, and unplanned matches can be placed by clicking them. A refused move says which rule it breaks, who or which court, and the slot in the way; organizers can move anyway over a rest-time refusal only, with a reason that is recorded. The Move dialog can also take a draft match off the plan.
- Planner publish bar: for each category on the day, Publish and Unpublish buttons with the number of draft changes since the last publish.
- Planner court time: add or remove the tournament's own time on each court for the day. A refused booking says who holds the court and until when.
- Venue setup on the Courts screen: org admins and organizers see which org venue a tournament plays at, and can move it to another venue or a new one. A refused move says why (a court still holds a match, or matches are still planned).
- Courts screen at an org venue: adding, renaming and removing courts now goes through the venue, so it works after a tournament moves to an org venue.
- Court maintenance at an org venue: org admins and organizers can put a court of the tournament's venue into maintenance and back. A tournament organizer from outside the org still cannot, and the refusal no longer shows an API path.

## API changes (competition core slice 2a)

- `force` without a non-blank `overrideReason` on court assignment or match start is now `422 OVERRIDE_REASON_REQUIRED` (it was accepted before).
- `POST /tournaments/{t}/matches/{m}/announce` is deprecated in favour of `POST /tournaments/{t}/courts/{c}/call`; it answers with `Deprecation` and `Sunset: Sat, 29 May 2027` headers.
- Call, replace and undo of a court call require `If-Match` (`428` without it).
- New tournament setting `requireCheckIn` (default off): players must be checked in today before they are called or put on a court. Tournaments that already took attendance today get it turned on.
- Undoing a check-in is per person: the player is absent in every event that day.
- Completing, archiving or deleting a tournament is refused (`409 MATCHES_ON_FLOOR`) while a match is called, on court or in progress.

## API changes (live scores, spec 01 server)

- Live push to public viewers is a paid entitlement: `POST /public/tournaments/{slug}/live-tickets` answers `404 LIVE_SCORES_NOT_ENABLED` unless the org or the tournament has `liveScores` on. Viewers without it keep polling the public read model.
- Platform admins set entitlements with `PUT /orgs/{orgId}/entitlements` and `PUT /tournaments/{tournamentId}/entitlements` (a tournament value of `null` inherits the org's). `Organization`, `Tournament`, `PublicTournament` and `MyMatch` tournaments now carry them (`liveScores`).
- Venue displays: `GET`/`POST /tournaments/{t}/displays` and `DELETE /tournaments/{t}/displays/{d}`. A display key (`cmdk1_…`, shown once) earns a live ticket on its own tournament even without live scores; without live scores a tournament allows 2 active displays (`409 DISPLAY_LIMIT`). Each display allows 4 WebSocket connections.
- `WsSubscribe.since` replays match changes from the last 15 minutes (up to 200) after `subscribed`; older or larger answers `resync`. `MatchSnapshot` carries `version`.
- Public live and court-board reads cache for 2 seconds (was 5); the live-ticket route allows 120 requests per minute per IP. Staging turns `PUBLIC_WS_ENABLED` on; production is unchanged.

## API changes (official results, spec 04 server)

- Breaking: `correctMatchScore` is renamed `correctMatchResult`. Its body drops `cascade` and adds `choice` and `confirmedAffected`; `If-Match` now carries the match's result revision (`Match.resultRevision`), not its version. `POOL_LOCKED` is gone: a result a later draw used answers `409 RESULTS_USED` with the choices. No partner is live yet.
- Breaking: `GET /matches/{m}/corrections` (`listMatchCorrections`) is replaced by `GET /matches/{m}/revisions` (`listMatchRevisions`).
- Called and on-court downstream matches now count as started: a winner change that reaches them asks to confirm the list (`409 DOWNSTREAM_STARTED` with `affected`).
- Resetting a final match takes the result revision as `If-Match`, writes a void revision, and resets started downstream matches after confirmation instead of refusing.
- Scoring rules are pinned at first play; a correction is judged by the rules the match was played under.

## Official results, spec 04 clients

- The correction dialog shows the result revision and its history. It lists started matches to confirm, offers "Reopen and redraw" or "Record and keep the draw" for a used draw, and on someone else's save shows the current result without resubmitting.
- Completing a match, recording a walkover and saving manual scores no longer retry after a 412, on the web and in the mobile scorer: they reload and say "This match changed. Check the score."

## API additions (floor screens follow-ups, spec 02)

- `courtUpdated` realtime events carry `onDeckMatch` and `calledAt`; public pages patch the called match in place instead of refetching the courts.
- `Match.calledCourtName` names the court a match is called to where names are resolved (`GET /me/matches`). The mobile card reads "On deck, Court 2".

## League fixtures on the courts (spec 05 5a-2a)

- `publishLeagueFixtures` (`POST .../league-sessions/{s}/fixtures`, ledger If-Match of the session day, optional `{startAt, endAt}`) creates a locked session's fixtures and plans them on the league venue's courts, inside the league's court windows, through the venue-day planner. It answers `{fixtures, incomplete, unscheduled, venueDay}`; a retry finds the same fixtures and plans only what is left.
- League slots and windows now share the `l:<league>` token, so the org cannot release a league window while fixtures are planned inside it (409 `OUTSIDE_WINDOW`), and a window a league books from its own schedule is stored as a league window.
- `MyLeagueSession.session.categoryId` names the session's hidden category, which its fixtures' matches carry.
- Staff session page: "Publish onto courts" on a locked session creates the fixtures and plans them on the session day, then says how many are on the courts and how many did not fit in the league's court time. Pressing it again plans only what is left.

## One schedule tool: the planner (spec 03 3c cleanup)

- "Schedule Matches" on a category opens the planner for that category alone; Match Control's Schedule button and its publish prompt (when times are missing) open the planner too.
- The old schedule dialog ("Create draft", "Publish N matches") is gone, with its client-side helpers. Match Control's unreachable "Reset Schedule" dialog is removed.

## League fixtures stay off court unless the session is locked (spec 05 5a-2c)

- Assign, call, replace call and start of a league fixture answer 409 `LINEUP_NOT_LOCKED` while its lineup is unlocked, so a fixture can no longer be called with pairs the re-lock is about to change.
- The floor write of a placement (assign, call, replace call, start, auto-assign, promote) now holds the fixture's session `locked` in the same transaction. A close or unlock that lands between the guard read and the write makes the command retry and refuse, so a closed session never gets a fixture in progress. Completion and the consistency repair are left out: completion already updates the session in its own transaction.

## League re-lock, withdrawal, player view and public table (spec 05 5c)

- `unlockLeagueLineup` (`DELETE .../league-sessions/{s}/lineup`, If-Match) opens a locked lineup again; refused with 409 `FIXTURES_IN_PLAY` while a fixture is called, on court or in progress. The next lock refuses with 409 `FIXTURE_STARTED` (`fixtureKeys`) a lineup that changes the pairs of a started or final fixture. Results wait while the lineup is open.
- A fixture that is not final and not in progress, with someone withdrawn or absent that day, shows `incomplete: true`, counts for nobody, and assign, call and start answer 409 `FIXTURE_INCOMPLETE` (`personIds`). Setting the person present again makes it playable. Nothing is regenerated.
- `listMyLeagueSessions` (`GET /me/league-sessions`) tells a player, for today's or still-running sessions, whether they are in the lineup, on standby, and late.
- The projector writes `public/t/{slug}/league-standings.json` for a league (`getPublicLeagueStandings`: season and latest closed session, names and numbers only); `PublicTournament` gains `kind`. The public page shows the league table instead of division tabs. The projector now reacts to `LeagueSession` changes (stream filter updated).
- Staff session page: "Change lineup" unlocks; incomplete fixtures are marked.
- When a league stops being public (back to draft, or archived) the projector overwrites its table with an empty one, so names do not stay readable. A lineup too large for one transaction (about 56 people with fixtures) is refused with 422 `LINEUP_TOO_LARGE` instead of a 500. The player view reads at most the 20 newest leagues and only player records that still name the caller.
- Known gap: the session name is staff free text and is now public on the league table.

## League staff screens (spec 05 5b)

- "New league" on the org page and in the navigation creates a tournament with `kind: 'league'`. A league opens on its league home: sessions by day, "New session", and the season table.
- The session page has four panels: attendance (tap a name to mark present, remove to mark absent, late shown), lineup (present people ordered by drag or arrows, groups of four drawn as ordered, leftover "No fixtures (needs four)", lock asks once and names anyone not checked in), fixtures (groups by rounds, read-only until publishing lands in 5a-2), and results and close (pending count, live table, close sends the counter it read, unplayed warning, reopen with a reason, history).
- A league hides Categories, Brackets and Registrations in the navigation.

## API additions (league sessions, spec 05 5a-1)

- A league is a tournament created with `kind: 'league'`; it starts with `settings.bibsEnabled: false`.
- New routes under the tournament: `listLeagueSessions`, `createLeagueSession`, `getLeagueSession`, `lockLeagueLineup` (If-Match), `closeLeagueSession` (`expectedCounter`), `reopenLeagueSession` (reason), `getLeagueStandings` (one session or the season). Writes are organizer level; reads add scorekeeper and check-in.
- Each session owns a hidden `league_session` category. The bracket and level routes refuse it with 409 `LEAGUE_CATEGORY`; it is left out of category lists, the summary report and public pages. Fixture-side registrations (`source: 'league_fixture'`) are left out of registration lists and counts.
- A league fixture's finalise, correction or reset bumps its session counter and is refused once the session is closed (409 `SESSION_CLOSED`).
- Late is derived on read, never stored: someone checked in after a session's lineup was locked, and not in it, shows under standby with `late: true`. A `late` or `standby` set by staff still blocks a lock.
- Close is refused with 409 `FIXTURES_IN_PLAY` (`matchIds`) while a fixture is called, on court or in progress; unstarted fixtures do not block. After close, assign, call and start on the session's fixtures answer 409 `SESSION_CLOSED`.
- The category, registration and import routes refuse a league session's category and fixture sides (409 `LEAGUE_CATEGORY`). Public read models leave out session categories, fixtures and fixture sides. A lineup holds at most 90 people.
- `Match` gains `fixtureKey` and `group`.
- Status changes (approve, reject, withdraw, reinstate, no-show), check-in, seeds and the check-in window also refuse league data (409 `LEAGUE_CATEGORY`). Realtime never sends a league fixture, its court card match or its standings to a public ticket, and replay skips them. Player history and stats leave out fixture sides.
- Known gaps: a close that loses a fixture version check reports `FIXTURES_IN_PLAY` for that fixture, even when the concurrent write was not a call or start (retrying the close is then correct). `late` compares the attendance `updatedAt` with `lockedAt`, so re-recording an early arrival after the lock shows them as late.

## API additions (venue court calendar, spec 03 3b-2)

- Tournament venue-day routes under `/tournaments/{t}/venue-days/{day}`: read the day, book and release court windows, place and remove slots, lock and unlock, publish and unpublish a category. Every write takes `If-Match` with the ledger version (428 missing, 412 stale) and an `Idempotency-Key`.
- Org venue-day routes under `/orgs/{orgId}/venues/{venueId}/days/{day}`: `getVenueDay` shows every holder's windows and every planned match as busy time (no people, no match ids); `bookVenueWindow` and `releaseVenueWindow` handle windows for a league of the org or an outside group. A tournament's window is released by the tournament (409 `WINDOW_HELD_BY_TOURNAMENT`).
- A match is planned on one venue day at a time, enforced in the same transaction as the ledger save (409 `MATCH_PLANNED_ON_OTHER_DAY`).
- A court window can no longer cover another event's planned match (409 `COURT_WINDOW_CONFLICT`, naming the holder and when the match ends).
- A venue day holds at most 500 windows and 1000 planned matches (409 `VENUE_DAY_FULL`). Removing is always allowed.
- `getMatch` no longer answers 304: plan copies change a match without bumping its version.
- Venue days must be calendar dates (400 `INVALID_VENUE_DAY` for `2026-02-31`). The org venue-day routes do not serve a tournament's own transition venue (404).

## Verification

- Repo state inspected on 2026-03-28:
  - `git status --short --branch`
  - `git rev-list --count 96ead60..origin/master`
  - `git rev-list --count origin/master..HEAD`
- Current counts at inspection time:
  - `5` commits on `origin/master` after the latest deployed commit
  - `81` additional local commits after `origin/master`

## Deployment

- Not deployed
- Next action required before release:
  - choose the next semantic version
  - create `docs/releases/v<next-version>.md`
  - run `npm run verify:release`
  - deploy from clean release state

## Risks / Follow-Ups

- The current package version is still `1.1.0`, so the next production release must bump the version before deploy.
- This draft mixes pushed and local-only work; trim it into a concrete release scope before the next production deployment.

## League pilot fixes (from the 5b staging walk)

- League home has a Players card: add someone from the club's player list or a new player, and remove a player. Sessions, attendance and the lineup draw from this roster (`createTournamentPlayer`, `deleteTournamentPlayer`).
- New session: the name field starts empty with "Session N" as a placeholder, so typing no longer appends to it. A blank name saves as "Session N".
- The tournament list card says "League" for a league instead of "Round Robin".
- Match Control, All matches: completed and walkover rows have "Correct result" in the row menu, which opens the score correction dialog. Organizers only, never in a volunteer session.
## Theme pass and shared patterns (spec 06 6a)

- Vuetify defaults: buttons are filled without a shadow (`flat`), cards are flat with a 1px outline, chips are tonal and small, tabs use the primary colour, data tables are comfortable with a sticky header. An outlined card without a colour now draws its line in the theme's border colour instead of near-black.
- New shared components in `src/components/common/`: `StatusBandCard` (coloured top band with a state label), `CountChipStrip` (count chips that filter; selecting the active chip clears it), `PageHeader` (title, one primary action, overflow menu). `EmptyState` now follows the theme (surface background, medium-emphasis text) instead of fixed grey and black.
- The five screens adopt these in 6b and 6c.

## Players and registrations screens (spec 06 6b, part 1)

- Players: the dark header and card list become a directory table (name, entries, contact, status, record) under a plain page header. A "Possible duplicates (n)" chip counts people who share a full name and opens the merge review; those rows show a second line (email, club or phone) to tell them apart. Contact and record columns hide on phones.
- Registrations: the six large tiles become one strip of count chips that filter (All, Bracket ready, Pending, Approved, Checked in, Withdrawn, No show, Rejected), replacing the Status select. The info banner is now a "Participants" link beside the tabs, and the header is compact, so the table starts in the first screen at 1024 by 768.
- Filter bar: fields get more room at tablet widths so labels are not cut.

## Courts screen (spec 06 6b, part 2)

- Each court card shows the same state band as Match Control (LIVE, READY, CALLED, FREE, CLOSED), the match on or called to the court, and the next match planned there.
- Courts are put in order by dragging a card by its handle, or with Move earlier and Move later. The order is stored as the court numbers 1 to n, so it holds after a reload and on other screens.
- New routes: `PUT /tournaments/{tournamentId}/courts/order` for a tournament's own courts (409 `VENUE_SHARED` at an org venue) and `PUT /orgs/{orgId}/venues/{venueId}/courts/order` for an org venue. `courtIds` must list every court once (422 `ORDER_MISMATCH`); a court changed meanwhile answers 409 `COURTS_CHANGED`. One transaction.
- Maintenance asks for a reason in a dialog, and the reason is sent with the request.
- A court added while someone is reordering makes the reorder answer 409 `COURTS_CHANGED` (reload and drag again), so two courts never share a number. Every court create bumps the venue's `courtsVer`, which the reorder conditions on.

## Bracket and organization screens (spec 06 6c)

- Organizer bracket: each match label shows the format ("M 1.1 · Best of 3"), and an empty later-round slot reads "Winner of M 1.2" instead of a blank.
- Organization page: the dark header becomes a plain page header. Tabs are Profile, Branding, Tournaments, Staff, Sponsors and Partner keys; logo and banner move to Branding.
- Staff tab: a table with name, email, role, status and joined date (joined hides on phones). Admins can remove a staff member after a confirm; nobody removes themselves, and the server still refuses the last admin.
- Pending invites (spec 06 4.1): adding an email that has no account stores an invite (shown as Pending, with its expiry) instead of an error. The first sign-in with that verified email adds them, only while the admin who invited is still an admin. Invites expire after 14 days, an org holds at most 50, and admins can remove one. "Copy sign-in link" copies the plain sign-in address; it grants nothing by itself.
- API: `POST /orgs/{orgId}/members` answers 202 with an `OrgMemberInvite` for an unknown email; `GET /orgs/{orgId}/members` returns `pendingInvites` on the first page to org and platform admins; new `DELETE /orgs/{orgId}/member-invites/{inviteId}`. New table item `ORGINVITE#<email> / ORG#<orgId>` with TTL. No infra change.
- Invite limits worth knowing: the 50-invite cap is soft (two invites sent at the same moment can land one over). An `Idempotency-Key` is ignored when the add becomes an invite (202); a retry re-invites, which only resets the expiry. An invite from a platform admin is never re-checked at claim; one from an org admin is honoured only while that admin is still an org admin, checked inside the claim transaction.

## On-screen defects (spec 06 6d)

- New version after a deploy: the new service worker takes over at once, and an open page shows "New version ready" with Reload and Later. It never reloads by itself, and Reload stays disabled while a scorer has unsent points.
- Tournament settings: a stored rest time of 0 now shows as 0, not 15.
- Phone app bar: under 600 px the bug report button moves into the account menu, so the bar no longer overflows.
- Platform user list: the row icon actions get tooltips (they already had labels for screen readers).
- Public page: two `blob:` errors from the content security policy are gone. The page swapped in a per-tournament install manifest through a blob URL, which the policy always blocked, so it never worked. The page keeps the tournament name as the tab and home-screen title. No policy change.
- Winner labels in the correction dialog: already fixed by spec 04 4b.
