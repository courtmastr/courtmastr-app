# CourtMastr end-to-end test report (round 2)

Tested 2026-11-28 on the local stack: web `http://localhost:3000`, mobile app `http://localhost:3100` (as web, 390x844), API `http://127.0.0.1:3010/v1` (in-memory). Desktop 1440x900 and phone 390x844, Chromium via Playwright. No repo code was changed.

Screenshots: `/mnt/project-files/courtmastr-ga/ui-test/screens/` (file names given per issue). Test scripts: `/tmp/claude-0/tester/`.

**Not tested:** AWS staging (unreachable), real Cognito sign-in, push notifications, QR scanning, native builds, two scorers on one match (TC-31), Spanish locale, file import, logo upload.

**Test data I changed (in-memory, a reseed restores it):** Riverside City Championships 2026 is now Completed (see T-01). Summit Grand Prix: five matches finished, a few with invalid scores (T-03), schedule drafted, Men's Singles published, "Court 9 (partner)" added. New tournament "QA Test Open 2027" in Summit. A partner sandbox org and two partner keys in Summit. Olivia Outsider registered and checked in at Lakeside Winter Cup; new account nina.newplayer@example.com.

## Summary

| Severity | Count |
|---|---|
| P0 blocks a persona | 2 |
| P1 major | 15 |
| P2 minor | 27 |
| P3 polish | 10 |
| **Total** | **54** |

| ID | Sev | Persona | Short title |
|---|---|---|---|
| T-01 | P0 | Organizer | "Move to Completed" ends a live tournament in one click, no confirm, no way back |
| T-02 | P0 | Player | Player added by the organizer sees no matches in the mobile app |
| T-03 | P1 | Scorer | Impossible scores accepted (25-10, 30-28) by manual entry and API |
| T-04 | P1 | Scorer | Web score pad: undo at 30-29 lets a 30-28 game be completed |
| T-05 | P1 | Spectator | Public live page only changes when the organizer presses "Push Update" |
| T-06 | P1 | Spectator | Public schedule and bracket show raw ISO timestamps |
| T-07 | P1 | Spectator | Pools tab and Standings tab rank the same pool differently |
| T-08 | P1 | Organizer | Pool to knockout: semi-finals pair two teams from the same pool |
| T-09 | P1 | Organizer | Re-Schedule puts a final at the same time as its first round |
| T-10 | P1 | Organizer | Match Control Re-Schedule dialog has no Publish; queue stays blocked |
| T-11 | P1 | Organizer | After "Create Tournament" the creator lands on "Tournament not found / staff only" |
| T-12 | P1 | Org admin / Partner | No partner key screen anywhere in the web app |
| T-13 | P1 | Player | Self check-in page fails with 403 for a signed-in registered player |
| T-14 | P1 | Player | Public page of a registration-open tournament has no Register button |
| T-15 | P1 | Scorer | Web score pad has no server, ends, interval or change-of-ends help |
| T-16 | P1 | Scorer | No retirement result; "Walkover" mid-match drops the game in play |
| T-17 | P1 | Spectator | "Bracket" tab leaves the public page for a different-looking page with no bracket tree |
| T-18 … T-54 | P2/P3 | various | see sections below |

Things that worked well: tenant isolation (every cross-club API and UI probe was denied), draft tournaments stay private, BWF point logic on both score pads (20-20 needs two clear, 30 caps the game, best of 3), mobile score pad (auto side swap between games, change-ends prompt at 11 in game 3, confirm before game and match end), seeding layout of 8-draws and of a 5-player draw with byes (1 and 2 in opposite halves, top seeds get the byes), winner advancement, wrong-PIN handling, delete-tournament typed confirmation, partner key scopes (read / sync / manage) and cross-org denial, no horizontal page scroll on any phone page, product name spelled "CourtMastr" everywhere I looked.

---

## 1. Platform admin (demo.admin@example.com)

Covered: tournaments list, /super/dashboard, /super/orgs, /super/users, /admin/reviews, /dashboard, /org/profile, /players. Issues: T-30, T-31, T-32, T-33, T-46.

## 2. Club / org admin (summit.owner@)

Covered: Organization page (Profile, Tournaments, Members, Sponsors), partner credentials through the API, cross-club URLs as riverside.owner@. Issues: T-12, T-34, T-35.

## 3. Tournament director (summit.organizer@, riverside.organizer@, demo.organizer@)

Covered: create wizard, state changes, categories, seeds, bracket generation (5 players, byes), courts, Re-Schedule, publish, Match Control (assign, auto-assign, release), check-in desk, leaderboard, reports, audit, overlays, public page panel, settings, delete. Issues: T-01, T-08, T-09, T-10, T-11, T-18 to T-29, T-47 to T-50.

## 4. Scorer (summit.scorer@ account, volunteer PIN on web and mobile)

Covered: one full match on web (30-29 game, 0-21, deciding game), one full match on the mobile pad by PIN (20-20, 22-20, game 3 change of ends, undo, swap), manual entry with six score sets, correction dialog, walkover, phone layout, wrong PIN. Issues: T-03, T-04, T-15, T-16, T-29, T-36 to T-41, T-51.

## 5. Check-in volunteer (summit.checkin@ account, PIN kiosk, organizer desk)

Covered: role redirects, kiosk by PIN on phone, rapid and bulk check-in at Lakeside Winter Cup, history. Issues: T-42, T-43, T-44, T-45, T-52.

## 6. Player (tester.outsider@, a new sign-up, a roster player's email)

Covered: sign-up, landing, self-registration on web, dashboard, deep links, mobile Player mode (Today, Matches, Me and alert settings). Issues: T-02, T-13, T-14, T-26, T-27, T-28. Accessibility findings that apply to every persona: T-52, T-53, T-54.

## 7. Spectator (signed out)

Covered: /t/<slug> for live, completed, registration-open, draft and unknown slugs; divisions; Schedule, Pools, Standings, Bracket tabs; club page; /find; schedule display, landing, champions, overlays and OBS views. Issues: T-05, T-06, T-07, T-17, T-23, T-24, T-25.

## 8. Facility partner (CourtReserve)

Covered with curl: create read and sync keys as org admin, read tournament, matches, courts, court blocks, events, org tournaments; write a court with the sync key; player upsert from the quickstart; cross-org reads; read key writing; sync key deleting; keys reading credentials. All behaved as documented. Issues: T-12, T-35.

---

## Issues

### T-01 (P0) "Move to Completed" ends a live tournament with one click
- Persona: organizer. Platform: web desktop and phone.
- Screen: `/tournaments/<id>/settings` (same banner on Registrations and Match Control).
- Steps: sign in as riverside.organizer@. Open Riverside City Championships 2026 (live, 3 matches on court, 14 of 25 played). Press "Move to Completed" in the state banner.
- Expected: a warning that matches are still in play, a confirm step, and a way to reopen.
- Actual: the tournament becomes Completed at once with a toast. The dashboard then says "Completed, Tournament finished" next to "3 LIVE NOW, 56% complete". No button moves it back, and the API refuses (`409 INVALID_TRANSITION` for LIVE). Every other state step ("Move to Registration Closed", "Move to Seeding") also has no confirm.
- Screenshots: `riv-move-completed.png`, `riv-completed-dashboard.png`.
- Likely source: `src/features/tournaments/components/StateBanner.vue`; transition rules in `services/api/src`.

### T-02 (P0) A player the organizer entered sees no matches in the mobile app
- Persona: player. Platform: mobile app.
- Screen: `http://localhost:3100/tabs/today`, `/tabs/matches`.
- Steps: sign in on the mobile app as `liam.novak.su1070@example.com` (the email on Liam Novak's roster entry in Summit Grand Prix; he is in the Men's Singles final on court).
- Expected: his matches, or a way to claim his player record.
- Actual: "Hi, liam.novak.su1070. No matches coming up." Matches and Results are empty. The roster player has `userId: null` and nothing in web or mobile lets a player claim the record. Only self-registered entries are linked, so Player mode is empty for every imported or desk-entered player, which is the normal case. A self-registered player (Olivia Outsider) also gets no sign of her entry in the app.
- Screenshots: `mob-liam_novak_su1070-home.png`, `mob-tester_outsider-tabs-matches.png`.
- Likely source: `services/api/src/handlers/registrations/selfRegister.ts` (only path that links a user), `apps/mobile/src/stores/player.ts`.

### T-03 (P1) Impossible badminton scores are accepted
- Persona: scorer, organizer. Platform: web, API.
- Screen: `/tournaments/<id>/matches/<matchId>/score`, "Manual Entry".
- Steps: on an in-progress match open Manual Entry and submit 25-10, 21-5. Repeat on another match with 30-28, 21-5.
- Expected: rejected. Past 21 a game ends only at a 2-point lead (22-20 … 29-27) or at 30-29.
- Actual: both saved and the matches completed (Men's Doubles match 3: "25-10, 21-5"; Women's Singles match 2: "30-28, 21-5"). 21-20 and 31-29 are rejected, but only with "Failed to submit scores" and no reason (server says `422 INVALID_GAME_SCORE`).
- Screenshots: `scorer-web-walkover-done.png` (shows the saved 25-10), `scorer-web-manual-dialog.png`.
- Likely source: game score validation in `services/api/src/matches/` (commands), message in `src/features/scoring/views/ScoringInterfaceView.vue`.

### T-04 (P1) Web score pad: undo at 30-29 lets a 30-28 game be completed
- Persona: scorer. Platform: web desktop and phone.
- Steps: score a game to 30-29. Press "Undo Point" under the loser. Press "Complete Game".
- Expected: undo takes back the last rally (the winner's 30th point), or completing is blocked while the score is not a finished game.
- Actual: the loser drops to 28, taps on the score do nothing, "Complete Game" stays active and saves "Game 1: 30-28". Each side has its own minus button, so any earlier point can be removed, not the last rally.
- Screenshots: `scorer-web-30-29.png`, `scorer-web-game2-start.png`.
- Likely source: `src/features/scoring/views/ScoringInterfaceView.vue` (`removePoint`, `currentGameReadyToComplete`).

### T-05 (P1) Public live page does not follow live scoring
- Persona: spectator. Platform: web desktop and phone.
- Screen: `/t/summit-grand-prix-2026`.
- Steps: finish matches as scorer. Reload the public page signed out.
- Expected: scores and results within about a minute (tester guide TC-32).
- Actual: the page kept showing the seed-time state ("Updated 10m ago", a finished match still LIVE at 21-18, 11-9) until the organizer pressed "Push Update" on the tournament dashboard. Other public views (`/tournaments/<id>/schedule`, `/bracket`, overlays) did show current data, so spectators get two different truths. Please confirm on staging whether a projector republishes there; locally nothing does.
- Screenshots: `pub-t_summit_grand_prix_2026.png`, `org-tournament-dashboard.png`.
- Likely source: `src/features/tournaments/components/PublicPagePanel.vue`, `src/composables/usePublishSnapshot.ts`, `services/projector`.

### T-06 (P1) Raw ISO timestamps on public schedule and bracket
- Persona: spectator. Platform: web desktop and phone.
- Steps: publish a schedule for Men's Singles, press Push Update, open `/t/summit-grand-prix-2026`, choose Men's Singles.
- Actual: the day header and match time read `2026-11-28T14:36:00.000Z`. The same string is on the Bracket page under the match.
- Expected: local date and time ("Sat 28 Nov, 2:36 PM").
- Screenshots: `pub-sgp-MensSingles-Schedule.png`, `pub-sgp-MensSingles-Bracket.png`.
- Likely source: `src/features/public/components/snapshot/ScheduleTab.vue`, `src/features/public/views/PublicBracketView.vue`.

### T-07 (P1) Pools tab and Standings tab disagree on pool order
- Persona: spectator. Platform: web phone and desktop.
- Screen: `/t/riverside-city-championships-2026`, Men's Singles.
- Actual: Pool B, all four players 1-1. Pools tab: 1 Rohan Lim (+6), 2 Omar Okafor (-2), 3 Kevin Larsen, 4 Lucas Patel. Standings tab: 1 Lucas Patel (-2), 2 Rohan Lim (+6), 3 Omar Okafor, 4 Kevin Larsen. Summit Masters Pool A also differs (Haruto Brennan 2nd on Pools, 3rd on Standings).
- Expected: one ranking rule on both tabs. With a four-way tie on wins, a player on -2 should not sit above one on +6.
- Screenshots: `pub-riverside-city-championships-2026-Pools-phone.png`, `pub-riverside-city-championships-2026-Standings-phone.png`.
- Likely source: `src/features/public/components/snapshot/PoolsTab.vue`, `StandingsTab.vue`.

### T-08 (P1) Pool to knockout draw pairs same-pool teams in the semi-finals
- Persona: organizer. Platform: API-generated draw, seen on web.
- Screen: Summit Masters 2026, Men's Doubles (`/t/summit-masters-2026`, Bracket).
- Actual: semi-finals are Marcus Hassan / Daniel Chen (Pool B winner) v Jonas Rossi / Mateo Kowalski (Pool B runner-up) and Anders Lee / Rohan Lim (Pool A winner) v Kevin Larsen / Aditya Tanaka (Pool A runner-up). Both are repeats of pool matches.
- Expected: cross-over, A1 v B2 and B1 v A2. Also Pool A ended in a full three-way tie (wins, games, points, head-to-head all level) and two teams advanced with no draw of lots or prompt to the organizer.
- Likely source: `services/api/src/matches/bracket-service.ts` (top_n_per_pool seeding).

### T-09 (P1) Re-Schedule plans a final at the same time as its feeder matches
- Persona: organizer. Platform: web desktop.
- Steps: Match Control, "Re-Schedule", keep defaults (30 min, 5 buffer, Sequential), "Generate Reflow Draft".
- Actual (planned times from the API): Men's Doubles round 1 match 4, both semi-finals and the final all at 15:45. Women's Doubles round 1 and its final both at 16:20. Men's Singles final at 14:36 while its semi-final was still on court. Each knockout category got a single time slot although 4 courts were free.
- Expected: later rounds after the rounds that feed them, with the rest time from settings.
- Screenshot: `org-mc-after-reflow.png`.
- Likely source: `src/features/tournaments/dialogs/AutoScheduleDialog.vue`, `src/composables/useMatchScheduler.ts`.

### T-10 (P1) No way to publish from Match Control; ready queue stays blocked
- Persona: organizer. Platform: web desktop and phone.
- Steps: live tournament, Match Control. 4 courts free, 25 matches waiting, all "Publish schedule first • Missing planned time". Press "Assign" on a court: "No matches ready to assign". Press Re-Schedule and generate a draft.
- Actual: the dialog says "Publish is a separate explicit action" but offers only Cancel and Generate. Nothing on Match Control publishes. The alert "25 matches blocked from assignment" does nothing when clicked. Publish only exists under Categories, in a per-category dialog ("Schedule Matches" then "Publish Draft"), and that dialog names the same action "Re-Schedule Times".
- Expected: Publish in the same dialog, or a link from the alert.
- Screenshots: `org-mc-assign-dialog.png`, `org-mc-after-reflow.png`, `org-category-schedule-after-gen.png`.
- Likely source: `src/features/tournaments/dialogs/AutoScheduleDialog.vue`, `src/features/tournaments/views/MatchControlView.vue`, `src/features/tournaments/components/AlertsPanel.vue`.

### T-11 (P1) New tournament: creator lands on "Tournament not found"
- Persona: organizer. Platform: web desktop.
- Steps: as summit.organizer@ finish the Create Tournament wizard.
- Actual: redirect to `/tournaments/<newId>/bracket` showing "Live Tournament Bracket, Tournament not found" with two toasts: "Tournament created successfully!" and "That page is for tournament staff." A manual reload of `/tournaments/<newId>` works.
- Expected: the new tournament's dashboard.
- Screenshot: `org-created-tournament.png`.
- Likely source: `src/features/tournaments/views/TournamentCreateView.vue`, staff guard in `src/router/index.ts` (memberships from `GET /me` not refreshed).

### T-12 (P1) Partner keys cannot be managed in the web app
- Persona: org admin, facility partner. Platform: web.
- Screen: `/org/profile` (tabs Profile, Tournaments, Members, Sponsors).
- Actual: no Integrations or partner key tab, and no reference to `partner-credentials` in `src/`. Keys can only be made with `POST /v1/orgs/{orgId}/partner-credentials` or the sandbox script. The API itself worked (create, scopes, rotate route present).
- Expected: create, name, scope, rotate, revoke and usage for keys, with the secret shown once.
- Screenshot: `orgadmin-tab-Members.png`.

### T-13 (P1) Self check-in fails for a signed-in player
- Persona: player. Platform: web phone.
- Screen: `/tournaments/01M8H91D5PFRJ24V1B9KQ9Q149/self-checkin` as tester.outsider@ after registering.
- Actual: red toast "Failed to load tournament: The caller is not allowed to perform this operation." (`403 GET /v1/tournaments/<id>`). Signed out, the same URL asks for a "Front-desk PIN" to unlock a kiosk, so a player can never check in from their own phone, although the mobile app has a "Check-in open" alert type.
- Likely source: `src/features/checkin/` self check-in view.

### T-14 (P1) No Register button on a registration-open public page
- Persona: player, spectator. Platform: web desktop and phone.
- Screen: `/t/lakeside-winter-cup-2027`.
- Actual: status "Upcoming", tabs Schedule / Standings / Bracket, "No schedule published yet". No link to `/tournaments/<id>/register`, no deadline, no entry list. The player dashboard says "Use the registration link from your club". (The public list of open tournaments is #261; this is the missing call to action on the tournament's own page.)
- Screenshot: `player-public-regopen.png`.
- Likely source: `src/features/public/components/snapshot/PublicPageHeader.vue`.

### T-15 (P1) Web score pad gives no serving or ends guidance
- Persona: scorer. Platform: web desktop and phone (account and PIN).
- Actual: no server marker, no service court (right/left by even/odd score), no doubles rotation, no toss or first-server choice, no interval notice at 11, no change-ends prompt in game 3, no swap-sides control, no game point / match point marker. The mobile pad has side swap and the game 3 prompt, so the two scorers' tools differ. On phone the header truncates to "Court 5 · Men's Singles · Games…" so the games score is hidden.
- Screenshots: `scorer-score-started.png`, `scorer-web-g3-11.png`, `vol-score-phone-2.png`.
- Likely source: `src/features/scoring/views/ScoringInterfaceView.vue`.

### T-16 (P1) No retirement; "Walkover" during play loses the current game
- Persona: scorer, organizer. Platform: web; mobile has neither.
- Steps: match at 21-18, 11-9. Web: Walkover, pick the winner, confirm.
- Actual: status "walkover", score kept as one game "21-18", "Final Score: 1 - 0". The 11-9 game is discarded. The confirm dialog does not name the winner. The mobile pad's More menu has only swap, undo and leave, so a phone scorer cannot record a walkover or retirement at all.
- Expected: Retired (score at the time kept, winner named) as a separate result from Walkover (no play).
- Screenshots: `scorer-web-walkover-confirm.png`, `scorer-web-walkover-reload.png`, `mob-more.png`.
- Likely source: `src/features/scoring/views/ScoringInterfaceView.vue`, `apps/mobile/src/views/scorer/ScorePadView.vue`.

### T-17 (P1) Public "Bracket" tab leaves the public page
- Persona: spectator. Platform: web desktop and phone.
- Steps: `/t/summit-grand-prix-2026`, press Bracket.
- Actual: navigates to `/tournaments/<id>/bracket`: dark page inside the white app shell with Login / Register header, title "Live Tournament Bracket" (also used for upcoming and completed events), matches as a flat list per round with no connecting lines, a green dot beside the first-named player even when that player lost (Anders Lee, lost 1-2), no winner emphasis, no link back to `/t/<slug>`, reviews block underneath.
- Expected: a bracket tree inside the public page, like the organizer's Brackets view.
- Screenshot: `pub-sgp-MensSingles-Bracket.png` (compare `org-sgp-bracket-ms.png`).
- Likely source: `src/features/public/components/snapshot/BracketTab.vue`, `src/features/public/views/PublicBracketView.vue`.

### T-18 (P2) Auto-assign sends duplicate requests and overrides "Release"
- Persona: organizer. Web. Opening Match Control with Auto-assign on fires several assignment calls for one match: console shows `412 VERSION_CONFLICT`, `409 ALREADY_ASSIGNED`, "[AutoAssign] Failed to assign match". Releasing a court moves the match straight to the next free court ("Court released…" and "Auto-assigned to Court 2" together), so a match cannot be held back without switching Auto-assign off. Screenshot `org-mc-release.png`. Source: `src/features/tournaments/views/MatchControlView.vue`.

### T-19 (P2) Categories page shows "Not Scheduled" and step "Schedule" for live, published categories
- Organizer. Web. `/tournaments/<id>/categories`. After publishing Men's Singles (a match was then auto-assigned), the card still reads "Not Scheduled", step 2 "Schedule matches and publish times". Live categories with finished matches show the same. Also "Total Players 0" beside "36 Total Registrations", "Bracket readiness 8 / 32" for a full 8 draw and "0 / ∞" on new categories. Screenshot `org-categories-after-ms-schedule.png`. Source: `src/features/tournaments/components/CategoryRegistrationStats.vue`.

### T-20 (P2) Knockout matches labelled "Pool 0" on Live View
- Organizer. Web. `/tournaments/<id>/live-view`: "Men's Singles · Pool 0" on every knockout match. Screenshot `org-tournaments_ID_live_view.png`. Source: `src/composables/useMatchScopeLabels.ts`.

### T-21 (P2) Tournament leaderboard mixes all events into one ranking
- Organizer. Web. `/tournaments/<id>/leaderboard`: Mixed Doubles pairs, singles players and doubles pairs ranked 1 to 36 together with a "Current Leader" card, a "Tie" chip on every row, and two columns "MP" and "Played" (MP is 2 per win plus 1 per loss, never explained on the row). Default view should be per event. On phone the title overlaps "Updated…", only #, Participant, Category fit, and "Tie" clips to "T". Screenshots `org-tournaments_ID_leaderboard.png`, `orgp-tournaments_ID_leaderboard-phone.png`. Source: `src/components/leaderboard/`.

### T-22 (P2) Raw IDs and developer text in organizer screens (regression of the raw-ID fix, new places)
- Organizer, admin. Web. Dashboard "Recent activity" and Audit Trail: "Match 1.3 completed: winner 01M8H91CXR2FZ3W91TPAPFYJV8." Match Control, All Matches: "#01M8H91F0W7B8DP7NFFM2AY54P" under every match and the note "Planned time uses plannedStartAt". Score correction dialog header: "01M8H91EQWCGGDPW2V48YWGCP8 · MATCH #3". Match list: "ID: 01M8H91F...". Audit operator shown as "org:admin", "tournament:scorekeeper". Screenshots `org-dashboard.png`, `org-mc-all-matches.png`, `scorer-web-correct-dialog.png`. Source: `services/api/src/matches/commands.ts` (audit text), `src/features/tournaments/views/MatchControlView.vue`, `src/features/scoring/components/ScoreCorrectionDialog.vue`.

### T-23 (P2) Knockout divisions get a league table that ranks knocked-out players above semi-finalists
- Spectator. Web. `/t/summit-grand-prix-2026`, Men's Singles, Standings: Jonas Rossi (lost his semi-final) is 2nd, above Mateo Kowalski and Liam Novak who were still in. Column "MP" reads as matches played but is points. Registration-open events show a table of zeros. Screenshot `pub-sgp-MensSingles-Standings.png`. Source: `StandingsTab.vue`.

### T-24 (P2) Public player search is empty
- Spectator. Web. `/find` (linked as "Search all players" on the club page): "0 total, No players registered yet" signed out and as platform admin, while 40+ players exist. Screenshot `mk-find-phone.png`. Source: `src/features/public/views/PlayerSearchView.vue`.

### T-25 (P2) Several public views with different content
- Spectator. Web. `/t/<slug>`, `/tournaments/<id>/schedule`, `/schedule?view=display`, `/landing`, `/bracket`, `/score`, `/champions` each have their own look and data. The schedule view counts only published matches ("1/2 complete, 50%") while the tournament has 52. Display mode shows the text "Bracket: /tournaments/summit-grand-prix…". Screenshots `ov-tournaments_ID_schedule.png`, `ov-tournaments_ID_live.png`.

### T-26 (P2) New and outsider accounts land on "Tournaments: Manage and view tournaments" (partial regression of #248)
- Player. Web. After sign-up or sign-in the first page is `/tournaments` with "No tournaments yet. Tournaments you help run appear here." The player dashboard is one click away. On `/tournaments/<id>/register`, `/player`, `/bracket` a player's side menu shows staff groups (Event Center, DAY OF, RESULTS, PREPARE, SHARE & STREAM). Screenshots `register-done-phone.png`, `player-register-submitted.png`.

### T-27 (P2) Self-registration form: no prefill, lost first tick, background 403
- Player. Web. `/tournaments/<id>/register`: name and email are empty although the account has them. The first click on a category checkbox did not stay ticked in two separate runs (the second click did). Each submit logs `403 GET /v1/players?email=…` and "Error loading player candidates". Ticking Mixed Doubles shows no partner fields. Screenshot `player-register-xd.png`. Source: `src/features/registration/views/SelfRegistrationView.vue`, `src/composables/usePlayerCandidatePicker.ts`.

### T-28 (P2) No profile or settings page on the web
- All signed-in personas. `/profile` and `/preferences` redirect to the dashboard. The user menu has My Tournaments, Help Center, Logout. No way to change name or password or alert settings on the web; alert settings exist only in the mobile app's Me tab. The menu shows role "Viewer" for players. Screenshot `user-menu-phone.png`.

### T-29 (P2) Mobile PIN entry needs the 26-character tournament ID
- Scorer. Mobile app `/scorer/pin`. "Tournament code" only accepts the internal ID (`01M8H91EN0F2KWY9ZN1B4TQBYQ`). The slug gives "That PIN is not right for this tournament." The organizer's Volunteer Access panel offers "Copy Link" and "Copy PIN" but no short code. Without the QR a volunteer cannot realistically type it. Screenshot `mob-pin.png`. Source: `apps/mobile/src/views/scorer/PinEntryView.vue`.

### T-30 (P2) Platform dashboard counters are wrong
- Admin. Web. `/super/dashboard`: "0 Total Orgs", "0 Total Users", "0 New Tournaments (30d)" above a list of 3 organisations created today, with 9 tournaments and 15 users. Screenshot `admin-super_dashboard.png`. Source: `src/features/super/views/SuperDashboardView.vue`.

### T-31 (P2) Platform Users lists everyone as "Viewer"
- Admin. Web. `/super/users`: org owners, organizers and scorers all show role "Viewer". Screenshot `admin-super_users.png`.

### T-32 (P2) Admin lists do not say which club a row belongs to
- Admin. Web. `/tournaments` cards carry no club name. `/players` shows "Arjun Chen" three times (one per club) with "— win rate" and no club. `/org/profile` opens Lakeside with no hint why. Tournament titles wrap to four lines in a narrow column at 1440. Screenshots `admin-landing.png`, `admin-players.png`.

### T-33 (P3) Review moderation page headed "WEBAPP ADMIN"
- Admin. Web. `/admin/reviews`. Screenshot `admin-admin_reviews.png`.

### T-34 (P2) Organisation Members: no emails, no volunteers
- Org admin. Web. Members tab: "No email • Joined 11/28/2026" for every member, roles in lower case, Demo Admin listed as a club admin, scorekeeper and check-in accounts not listed anywhere (tournament Settings shows only Co-Organizers). Tournaments tab mixes "Live" text with an "ACTIVE" chip and lower-case "badminton". Screenshot `orgadmin-tab-Members.png`.

### T-35 (P3) Partner API checks the body before the key's scope
- Partner. API. A read key posting an incomplete body to `POST /tournaments/<id>/courts` gets `400 VALIDATION_FAILED` with the field list; with a valid body it gets `403`. Scope should be checked first.

### T-36 (P2) PIN volunteer can open "Correct" on every finished match
- Scorer (PIN). Web phone. Scoring kiosk lists all completed matches, each with a "Correct" button, and Manual Entry and Walkover are also open to the PIN role. A shared 6-digit PIN should not allow changing final results. Screenshot `vol-scoring-kiosk-phone.png`.

### T-37 (P2) Scorer sees no player names before starting; court lost after finishing
- Scorer. Web. The Ready screen shows "Match #2, Round 2 • Court 1, Match is ready to begin" with no names. After completion the header says "Round 2 • Unknown Court". Screenshots `scorer-score-initial.png`, `scorer-web-match-complete.png`.

### T-38 (P3) Web score pad wording
- "Game point reached. Complete the game or undo the last point." appears when the game is already won. The last game ends the match on "Complete Game" with no "this ends the match" confirm (mobile has one).

### T-39 (P2) Background 403/401 on scorer screens (regression of the background-error fix, console only)
- Scorer account: `403 GET /tournaments/<id>/players` on every score page. PIN volunteer: `401` on `/registrations` and `/players`. No toast now, names still resolve, but each page load logs errors.

### T-40 (P3) Scorer side menu shows empty groups
- Scorer, check-in, player. Web. "DAY OF", "PREPARE", "SHARE & STREAM" headers with nothing under them. Screenshot `scorer-score-started.png`.

### T-41 (P3) Mobile pad small points
- Previous games line ("21-18, 20-22") stays in participant order after sides swap, so it reads against the wrong side. No court or event name on the pad. No interval notice at 11 in games 1 and 2. Screenshot `mob-swap.png`.

### T-42 (P2) Checking in one doubles player checks in the partner too
- Check-in. Web. Lakeside Winter Cup, type "Chloe Lim", Enter. Daniel Okafor (her partner, not present) also turns "Checked In" with the same bib 102. Header counts entries ("7/12") while Bulk lists 17 people and History says "9 checked in". Screenshot `org-checkin-bulk.png`. Source: `src/features/checkin/composables/useFrontDeskCheckInWorkflow.ts`.

### T-43 (P2) Check-in times differ by six hours between tabs
- Check-in. Web. Recent Check-ins: "Bib 101 • 2:51 PM". History tab, same event: "8:51 AM", actor "admin" instead of the user's name. Screenshot `org-checkin-history.png`.

### T-44 (P2) Rapid check-in has no name suggestions
- Check-in. Web and phone. Typing shows nothing; Enter on a partial name gives "Multiple participants match this name". The volunteer must type a unique name or use Bulk. Undo lasts 5 seconds and the Recent list empties on reload. Screenshot `org-checkin-search.png`.

### T-45 (P3) PIN check-in kiosk shows less than the account view
- Check-in (PIN). Phone. No "36/36 checked in" counter and "No urgent matches" while the account view lists two players due in 20 minutes. Kiosk has a "Back to tournament dashboard" button a volunteer cannot use. "Now Playing" rows offer "Check In" for players marked "Already checked in today". Screenshot `vol-checkin-kiosk-phone.png`.

### T-46 (P3) Unknown URLs go to the home page
- All. Web. `/nonexistent/page` redirects to `/` with no "page not found". Source: `src/router/index.ts` catch-all.

### T-47 (P2) Match Control cards cut off doubles names
- Organizer. Web 1440. Court cards: "Sebastian Moreau / …", queue rows "Haruto Brennan / Nikhil S". Court cards show only the current game's points and "G2", not games won. Queue order is not by round (R4 before R3, R6 before R4). Screenshot `org-tournaments_ID_match_control.png`. Source: `src/features/tournaments/components/CourtCard.vue`, `ReadyQueue.vue`.

### T-48 (P3) Draft "Push Update" reports success but publishes nothing
- Organizer. Web. Summit Winter League (Draft): "Push Update" toasts "Public page updated"; `/t/summit-winter-league-2027` stays "Tournament not found" (correct privacy, wrong message). Screenshot `pub-draft-after-push.png`.

### T-49 (P3) Create wizard and seeds dialog
- "End date must be after start date" shows twice. Step 2 "Continue" is disabled with no hint that a category is needed. Scoring format is not asked. "Setup Category" opens "Edit Category". Opening Manage Seeds right after page load showed "Unknown" for all five players once; a second later the names were there. Screenshots `org-create-bad-dates.png`, `org-new-seeds.png`.

### T-50 (P3) Reports and labels
- Reports: all duration figures "Not enough data yet" because 18 completed matches have no start time. Tournament header shows lower-case "badminton". Every page title is "CourtMastr" on staff screens (public pages have proper titles).

### T-51 (P2) Phone header layout in volunteer mode
- Scorer (PIN). Phone. "VOLUNTEER MODE" sits against the left edge, the "Scorekeeper" chip is clipped to "Scorekeep" and overlaps it. In the signed-in phone header the global search collapses to an empty outlined box. Screenshots `vol-score-phone-2.png`, `orgp-tournaments_ID_leaderboard-phone.png`.

### T-52 (P2) Touch targets under 32 px on phone
- All staff. Phone. Measured: "Score" 60x28, "Correct" 89x28, "Filters" 81x28, "Check In" 78x28, "Undo last check-in" 157x28, "Assign" 295x28, "Release court" 86x28, "Push Update" 228x28, edit icons on Registrations 12x12, header Login 58x28. Target is 44 px.

### T-53 (P2) Low text contrast
- All. Grey `#9e9e9e` on white 2.7:1 (login subtitle, "Manage and view tournaments", "vs", Draft chip). Slate `#94a3b8` 10 px stat labels 2.3 to 2.6:1. White on orange button "Enter Match Control" 2.8:1. White on green live banner 3.3:1. Status chips: Registration Open 2.8:1, Completed 3.2:1, Live 3.3:1. Need 4.5:1.

### T-54 (P2) Missing labels and headings
- Organizer. Registrations: row checkboxes and the three filter selects have no accessible name; Match Control category select and the two view toggle buttons are unnamed. No `<h1>` on tournament dashboard, Match Control and Check-in. Volunteer PIN field has no label text for screen readers.
