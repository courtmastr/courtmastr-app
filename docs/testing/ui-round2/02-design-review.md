# CourtMastr design review of tester round 2

Reviewed 2026-11-28 against `01-tester-report.md` (T-01 to T-54), the screenshots in `screens/`, and the code in `/home/user/courtmastr-app` (web `src/`, mobile `apps/mobile/src`). No repo code was changed. I did not re-run the app; findings rest on the tester's screenshots and on reading the components named below.

## How to read this

- Part 1: verdict for every tester issue.
- Part 2: extra design problems seen in the screenshots (D-01 to D-10).
- Part 3: shared rules that several specs rely on.
- Part 4: 28 issue items to file, each with priority, covered IDs, spec, acceptance criteria and files.
- Part 5: items that need a product decision, with my recommended default.

House rules applied throughout: Vuetify 3 components only on web, Ionic on mobile; confirmations use `BaseDialog` / `v-dialog` (CP-001, CP-016), never native dialogs; feedback through `notificationStore.showToast` (CP-005); list empty states use `EmptyState` (CP-017); no coloured side-stripe wider than 1px, no gradient text, no purple-blue gradient, no Inter-only on public pages (AGENTS.md section 14). The dark public look and flat staff pages from #256 stay as they are.

## Item count

| Priority | Items |
|---|---|
| P0 | 2 |
| P1 | 14 |
| P2 | 11 |
| P3 | 1 |
| **Total** | **28** |

---

## Part 1. Verdict per tester issue

| ID | Verdict | Item | Note |
|---|---|---|---|
| T-01 | Design change + API change | 1 | Needs confirm dialogs and a Reopen path. Reopen needs a product decision (PD-1). |
| T-02 | Needs product decision, then design change | 2 | How a player record gets linked to an account (PD-2). |
| T-03 | Logic fix + design change (error copy, inline validation) | 3 | |
| T-04 | Design change | 3 | One Undo that removes the last rally. |
| T-05 | Logic-only fix, small design change | 6 | Auto-publish is logic. Design adds a stale notice and a truthful panel state. |
| T-06 | Logic-only fix | 7 | I give the exact format so it is not guessed. |
| T-07 | Logic-only fix, small design change | 9 | One ranking source. Design adds tie marker and footnote. |
| T-08 | Logic-only fix + needs product decision for unbreakable ties | 10 | PD-3. |
| T-09 | Logic-only fix | 11 | Design adds one warning line in the dialog. |
| T-10 | Design change | 12 | |
| T-11 | Logic-only fix | 13 | |
| T-12 | Design change (new screen) | 14 | |
| T-13 | Needs product decision, then design change | 15 | PD-4. |
| T-14 | Design change | 16 | |
| T-15 | Design change | 4 | |
| T-16 | Design change + API change | 5 | |
| T-17 | Design change | 8 | The in-page `BracketTab` already exists but `switchTab` routes away. |
| T-18 | Logic-only fix + small design change | 17 | "Hold" state after a manual release. |
| T-19 | Logic-only fix | 18 | |
| T-20 | Logic-only fix | 18 | |
| T-21 | Design change | 19 | |
| T-22 | Design change (copy) + logic | 20 | |
| T-23 | Design change | 9 | Hide league table for knockout divisions. |
| T-24 | Logic-only fix | 21 | Empty-state copy corrected too. |
| T-25 | Needs product decision | 21 | PD-5. |
| T-26 | Design change | 22 | |
| T-27 | Logic fix + design change | 22 | |
| T-28 | Design change (new small page) | 22 | |
| T-29 | Needs product decision, then design change | 23 | PD-6. |
| T-30 | Logic-only fix | 24 | |
| T-31 | Logic-only fix | 24 | |
| T-32 | Design change | 24 | |
| T-33 | Design change (copy) | 20 | |
| T-34 | Logic fix + design change | 24 | |
| T-35 | Logic-only fix | 28 | API only. |
| T-36 | Needs product decision | 25 | PD-7. |
| T-37 | Design change | 4 | |
| T-38 | Design change (copy + confirm) | 3 | |
| T-39 | Logic-only fix | 25 | |
| T-40 | Design change (hide empty groups) | 22 | |
| T-41 | Design change | 27 | |
| T-42 | Design change | 26 | Per-player check-in for pairs. |
| T-43 | Logic-only fix | 26 | Time zone and actor name. |
| T-44 | Design change | 26 | |
| T-45 | Design change | 26 | |
| T-46 | Design change | 28 | |
| T-47 | Design change | 17 | |
| T-48 | Design change | 6 | |
| T-49 | Design change (copy) + logic | 28 | |
| T-50 | Logic-only fix + copy | 20, 28 | Labels in 20, durations and titles in 28. |
| T-51 | Design change | 27 | Score header truncation is in item 4. |
| T-52 | Design change | 27 | |
| T-53 | Design change | 27 | |
| T-54 | Design change | 27 | |

No tester issue is "Not an issue". No two are exact duplicates; overlaps are: T-38 sits inside T-04's fix, T-23 and T-07 share one ranking fix, T-36 and T-16 share the PIN-role decision, T-51's score header is the same strip as T-15.

---

## Part 2. Extra design problems the tester did not report

| ID | Sev | Where | Problem | Item |
|---|---|---|---|---|
| D-01 | P3 | Staff pages | Coloured side stripes 3 to 4px wide: live court cards (`MatchControlView.vue` lines 2300 to 2324), alert rows (`AlertsPanel.vue` 370 to 378), bulk check-in rows (`BulkCheckInPanel.vue` 157, 162), `CheckInRow.vue` 267 to 275, registration stat tiles on phone, `OrgProfileView.vue` 627, `PlayersListView.vue` 173, `AuditLogViewer.vue` 416, `BracketView.vue` 428. The rule is written for public pages, but the house direction is the same everywhere. | 27 |
| D-02 | P2 | `/t/<slug>` Schedule (`pub-sgp-MensSingles-Schedule.png`) | At 1440 the match card puts both names at the far left and a lone "vs" in the centre of a 1400px card. No winner emphasis, the score sits under the second name whoever won, an empty clock icon shows when there is no time, and "TBD" is as bold as a real name. | 7 |
| D-03 | P1 | Dashboard after completing (`riv-completed-dashboard.png`) | "Step 4 of 4, Completed" beside "3 LIVE NOW", "6 IN QUEUE" and a Public Page chip "Live". Three conflicting statuses on one screen. | 1 |
| D-04 | P2 | Match Control on phone (`orgp-tournaments_ID_match_control-phone.png`) | Nine court cards stacked at about 200px each push the Ready Queue more than 2,400px down. The Alerts panel lists "Court N Available" eight times. | 17 |
| D-05 | P2 | Registrations on phone (`orgp-tournaments_ID_registrations-phone.png`) | Six stat tiles take two screens before the list. The table squeezes names to one word per line. | 27 |
| D-06 | P2 | Leaderboard on phone | Two titles ("Leaderboard" and "Tournament Leaderboard") and two back arrows; "Updated" wraps under the title. | 19 |
| D-07 | P2 | Check-in on phone (`checkin-acct-checkin-phone.png`) | Title truncated to "CH…" because the back button and logo take the row. Row text truncated to "3:10 PM •…". | 27 |
| D-08 | P3 | Categories (`org-categories-after-ms-schedule.png`) | Each card says "Schedule" four times (chip, stepper, callout with link, full-width button). Six stat tiles in six pastel colours. | 18 |
| D-09 | P2 | Score correction dialog (`scorer-web-correct-dialog.png`) | White title on solid orange `#F97316` (2.8:1). "Original Entry 2:40:05 PM" wraps to four lines. Winner chip clipped to "Sebastian Mor". | 20 |
| D-10 | P2 | Mobile score pad (`mob-scorepad.png`) | The blue outline marks the side that is ahead (`.half.leading`), which reads like a server marker. The pad has no server marker at all. | 4 |

---

## Part 3. Shared rules used by the specs

**R1. Date and time display (all public and staff surfaces).** Always render in the viewer's local time zone from the ISO value.
- Time: `h:mm a` in `en` ("2:36 PM"). Use `Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' })`.
- Day header: "Sat 28 Nov" (`weekday: 'short', day: 'numeric', month: 'short'`). Add the year only when it differs from the current year.
- Combined: "Sat 28 Nov, 2:36 PM".
- Never show an ISO string, seconds, or a UTC marker. Put the helper in a new `src/utils/dateTime.ts` (`formatMatchTime`, `formatMatchDay`, `formatMatchDateTime`) and use it in every place listed in items 7 and 26.

**R2. Badminton game score rule (one shared function for pad, manual entry, correction and API).** A game is finished only when: winner has 21 and loser has 19 or fewer; or winner has 22 to 29 and leads by exactly 2; or the score is 30-29. Anything else is "not finished" or "not possible".

**R3. Confirm dialog pattern.** `BaseDialog` (or `v-dialog max-width="480" persistent`), `v-card-title` as a question, body text of at most three lines, actions right-aligned: text `Cancel` then one filled action button named with the verb. Destructive or hard-to-undo actions use `color="error"` or `color="warning"`. On a 390px phone the dialog is full width minus 16px margins and both buttons are at least 44px tall. Focus starts on Cancel. Escape closes.

**R4. Touch targets.** Any control a volunteer or organizer taps on a phone is at least 44x44px. In Vuetify that means `size="default"` or larger with `min-height: 44px`, never `size="small"` or `x-small` at the `xs` breakpoint. Icon-only buttons use `v-btn icon size="44"` with an `aria-label`.

**R5. Status colours on light staff pages (contrast 4.5:1 or better).**

| Use | Now | Change to |
|---|---|---|
| White text on green strip or chip | `#16A34A` (3.3:1) | `#15803D` (5.0:1) |
| White text on orange button or dialog bar | `#F97316` (2.8:1) | `#C2410C` (5.2:1) |
| Secondary grey text on white | `#9E9E9E` (2.7:1) | `#64748B` (4.8:1) |
| Stat labels on white | `#94A3B8` at 10px | `#475569` at 11px minimum |
| Tonal status chips | tinted text on tint | keep the tint background, set text to the 700 shade: blue `#1D4ED8`, green `#15803D`, slate `#475569`, amber `#B45309` |

Change these in `src/plugins/vuetify.ts` (theme tokens) so every screen picks them up.

---

## Part 4. Issue items

### P0

#### Item 1. Confirm every tournament state change and allow reopening a completed tournament
- Priority: P0. Covers: T-01, D-03. Decision: PD-1.
- Screens: state banner on Settings, Registrations, Participants, Match Control; tournament dashboard.
- Files: `src/features/tournaments/components/StateBanner.vue`, new `src/features/tournaments/dialogs/StateChangeDialog.vue`, `src/composables/useTournamentStateAdvance.ts`, `src/features/tournaments/views/TournamentSettingsView.vue`, `MatchControlView.vue`, `src/features/registration/views/RegistrationManagementView.vue`, `ParticipantsView.vue`, `TournamentDashboardView.vue`, `src/features/tournaments/components/PublicPagePanel.vue`; API `services/api/src/handlers/tournaments/transitionTournamentState.ts`, `services/api/src/workspace/tournaments.ts`.

Spec:
1. `StateBanner` no longer emits `advance` straight to the store. The button opens `StateChangeDialog` (built on `BaseDialog`, rule R3). The parent runs the transition only on confirm.
2. Dialog copy per step:

| Step | Title | Body | Confirm button |
|---|---|---|---|
| Draft to Registration Open | Open registration? | Players can register from the public page and the registration link. | Open registration (primary) |
| to Registration Closed | Close registration? | New entries stop. You can still add players yourself. | Close registration (primary) |
| to Seeding | Start seeding? | Entries are fixed for the draw. | Start seeding (primary) |
| to Bracket Generated / Locked | Lock the draw? | Brackets can no longer be regenerated without an emergency unlock. | Lock the draw (primary) |
| to Live | Start the tournament? | Scoring opens and the public page shows the event as live. | Start tournament (primary) |
| Live to Completed, nothing outstanding | Complete the tournament? | All {total} matches are finished. Results become final and scoring closes. | Complete tournament (primary) |
| Live to Completed, matches outstanding | Complete with matches unfinished? | see below | Complete anyway (`color="error"`) |

3. Completing with matches outstanding: the body shows a `v-alert type="warning" variant="tonal"` with the counts as a list: "{n} matches on court now", "{n} matches not played". Below it a `v-checkbox` labelled "I understand unfinished matches will have no result". "Complete anyway" is disabled until the box is ticked. Counts come from the same `liveStats` the banner already receives; when the banner has no stats (Settings, Registrations) the parent passes them or the dialog loads them and shows a `v-progress-linear indeterminate` in place of the alert while loading. If loading fails show "Could not check for unfinished matches." and keep the checkbox requirement.
4. Completed state: the banner shows a second button, `variant="outlined"`, label "Reopen tournament", visible to organizers and admins. It opens a dialog: title "Reopen this tournament?", body "The tournament goes back to Live. Scoring opens again and the public page shows it as live.", buttons Cancel / "Reopen tournament" (primary). Wire it to the existing `revert` emit, which parents already map to `transitionTo('LIVE')`. The API must allow COMPLETED to LIVE and write an audit entry.
5. Toasts: success "Tournament is now {state}." and after reopening "Tournament reopened. It is Live again." Errors: "Could not change the tournament state. {server reason}" and never a bare failure.
6. Dashboard when Completed: the stat tiles change to Entries, Matches played, Unfinished (shown only if above zero, amber text), Complete %. "LIVE NOW" and "IN QUEUE" tiles are not shown. The Public Page chip reads "Final" (neutral chip) and not "Live". Banner eyebrow "Step 4 of 4" is removed for Completed; keep "Completed" and the View Leaderboard button.
7. Layout: desktop banner unchanged (text left, buttons right). At 390px buttons stack full width under the text, 44px tall, primary first.
8. Accessibility: dialog has `aria-labelledby` on its title; the warning counts are a real list; the checkbox label is clickable.

Acceptance criteria:
- No state button changes state without a dialog.
- With 3 matches on court, "Complete anyway" is disabled until the checkbox is ticked, and the counts shown match Match Control.
- A Completed tournament shows "Reopen tournament"; using it returns the tournament to Live and the API returns 200.
- A Completed dashboard shows no "LIVE NOW" tile and no "Live" public chip.
- Cancel and Escape leave the state unchanged.

#### Item 2. Let a signed-in player see matches entered for them by the organizer
- Priority: P0. Covers: T-02. Decision: PD-2.
- Screens: mobile `/tabs/today`, `/tabs/matches`, `/tabs/me`; web `/dashboard` for players.
- Files: `apps/mobile/src/views/player/TodayView.vue`, `MatchesView.vue`, `apps/mobile/src/views/MeView.vue`, `apps/mobile/src/views/LinkView.vue`, `apps/mobile/src/stores/player.ts`; API `services/api/src/handlers/registrations/selfRegister.ts` and a new link handler; web player dashboard under `src/features/dashboard/views/`.

Spec (recommended default, see PD-2):
1. Automatic link: when an account with a verified email signs in, the API links every roster player whose email matches (same club scope rules as today) and has `userId: null`. No UI step.
2. Today, empty state when the account has no linked player:
   - Heading: "No matches yet"
   - Body: "We could not find a player entry for {email}. If your club entered you with a different email, ask the organizer to add this one, or enter the player code from your check-in slip."
   - Primary button: "Enter player code" (opens `LinkView`). Secondary text button: "Find a tournament" (opens the Watch search).
3. Today, empty state when linked but nothing scheduled: "You are entered in {tournament}. Your first match time shows here when the schedule is published." Below it a card listing the entry: event name, partner name if doubles, status chip (Entered / Checked in).
4. Greeting uses the player's first name when linked ("Hi, Liam"); otherwise "Hi" with no email fragment.
5. Matches tab empty state: "No matches to show. Matches appear after the draw is made."
6. Me tab: a "Player profile" row showing "Linked to Liam Novak, Summit Badminton Club" or "Not linked" with the same "Enter player code" action.
7. Organizer side (web Registrations row menu): action "Copy player code" so a desk volunteer can hand it over. Small addition; uses the existing row menu.
8. States: loading uses Ionic skeleton text (three lines); error "Could not load your matches. Pull down to try again."
9. Accessibility: buttons 48px tall, body text at least 16px, contrast as the current dark theme.

Acceptance criteria:
- Signing in as `liam.novak.su1070@example.com` shows his Men's Singles match on Today without any extra step.
- An account with no matching entry sees the "No matches yet" state with a working "Enter player code" button.
- A self-registered player sees her entry card before any schedule exists.

### P1

#### Item 3. Score entry accepts only real badminton scores, and Undo removes the last rally
- Priority: P1. Covers: T-03, T-04, T-38.
- Screens: web score pad, Manual Score Entry dialog, Score Correction dialog; API validation.
- Files: `src/features/scoring/views/ScoringInterfaceView.vue`, `src/features/tournaments/dialogs/ManualScoreDialog.vue`, `src/features/scoring/components/ScoreCorrectionDialog.vue`, `GameScoreEditor.vue`, shared rule in `packages/` (wherever the mobile pad's rule lives) and `services/api/src/matches/commands.ts`.

Spec:
1. One shared validator implementing rule R2, used by web pad, manual entry, correction and the API.
2. Web pad undo: remove the two per-side "Undo Point" buttons. Add one `v-btn variant="tonal" prepend-icon="mdi-undo"` labelled "Undo last point" below the two score tiles, full width on phone, 48px tall. It removes the most recent rally whichever side won it. Disabled at 0-0 with no history in the game. This matches the mobile pad's main Undo.
3. "Complete Game" is shown only when the current score passes R2. After an undo that makes the score unfinished the button disappears and tiles accept taps again.
4. Message under the tiles when the game is won: "Game {n} to {winner}, {score}. Confirm to continue." (replaces "Game point reached…").
5. Button label: "Confirm game {n}" for a non-deciding game; "Confirm game and end match" when this game decides the match. The second opens a dialog (R3): title "End the match?", body "{winner} wins {games}, {score list}. The result is sent and the court is freed.", buttons "Undo last point" (text) / "End match" (primary).
6. Manual entry and correction: validate each game on blur and on submit. Show the error under the row using `v-text-field` `error-messages`, and disable Submit while any row is invalid. Copy:
   - Not finished: "Game {n} is not finished. A game ends at 21 with a 2-point lead, or at 30-29."
   - Not possible: "Game {n}: {a}-{b} is not a possible score. Past 20-20 the winner leads by exactly 2, up to 30-29."
   - Game after the match was decided: "Game 3 was not needed. Clear it or correct games 1 and 2."
   - No winner yet: "Enter enough games for one side to win 2."
7. A server rejection shows the server reason in the toast: "Score not saved. {message}". Map `INVALID_GAME_SCORE` to the copy above.
8. Helper text in the manual dialog changes to: "Enter each finished game. Leave game 3 empty if it was not played." Inputs get `inputmode="numeric"`, `min="0"`, `max="30"`, and an `aria-label` "Game {n}, {player name}".
9. Layout: unchanged on desktop. At 390px the two score inputs sit side by side under the "Game n" label with the player names as column heads; error text spans the row.

Acceptance criteria:
- 25-10, 30-28, 21-20 and 31-29 are rejected in manual entry, correction and the API, each with the reason shown.
- 21-19, 22-20, 29-27 and 30-29 are accepted.
- At 30-29 "Undo last point" returns the score to 29-29, and no "Confirm game" button shows.
- The deciding game cannot be confirmed without the "End the match?" dialog.

#### Item 4. Web score pad: server, service court, interval, change of ends, game and match point, and a readable header
- Priority: P1. Covers: T-15, T-37, D-10, score-header part of T-51.
- Screens: `/tournaments/<id>/matches/<matchId>/score` (account and PIN), mobile pad for the server marker only.
- Files: `src/features/scoring/views/ScoringInterfaceView.vue`, `src/components/layout/VolunteerLayout.vue`, `apps/mobile/src/views/scorer/ScorePadView.vue`, shared serving logic in `packages/` next to the score rule.

Spec:
1. Ready screen (before start) shows who is playing. Replace "Match is ready to begin" with a card: names of both sides in `text-h6` ("Rohan Lim" / "vs" / "Jonas Rossi"; doubles on two lines per side), then event, round and court in `text-body-2`. Under it: a `v-btn-toggle mandatory` labelled "Who serves first?" with the two side names (for doubles a second toggle "Server" with the two partner names appears after the side is chosen), then "Start Match" (`size="x-large"`, disabled until a server is chosen). Helper text: "Ask the players who won the toss."
2. Header strip, always visible, never truncated: line 1 "{Court} · {Event} · {Round}"; line 2 "Games {a}-{b}" in `text-subtitle-1 font-weight-bold`. At 390px these are two lines; line 1 may wrap, line 2 never truncates. Remove "Match #2" as the main title; the names are the title.
3. Server marker: a filled shuttle icon (`mdi-badminton`) with the text "Serving" in a small chip inside the serving side's tile, top left. Under the score in that tile: "Right court" when the server's score is even, "Left court" when odd. For doubles the chip names the server ("Serving: A. Lee") and the tile lists both partners with the server first. The marker follows the rally winner; doubles rotation follows standard rules (serving side wins the rally: same server, switches court; receiving side wins: they serve from the court that matches their score).
4. Game point / match point: a chip above the tiles, `color="warning" variant="tonal"`, text "Game point, {name}" or "Match point, {name}". Shown only while the next rally can end the game or match.
5. Interval: when the leader first reaches 11, a `v-snackbar location="top" timeout="6000"` says "Interval. 60 seconds." In the deciding game it is a dialog instead (R3): title "Change ends", body "{leader} reached 11 in the deciding game. Players change ends.", buttons "Not now" / "Swap sides" (primary). Same wording as the mobile pad.
6. Between games: after confirming a game, a snackbar "Change ends. Sides swapped on the pad." and the tiles swap automatically, as on mobile.
7. Swap control: a `v-btn variant="text" prepend-icon="mdi-swap-horizontal"` "Swap sides" beside "Undo last point".
8. After completion the header keeps the court name it had. Never show "Unknown Court"; if no court was assigned, omit the court part.
9. Mobile pad: add the same "Serving" marker and "Right court / Left court" line, and change the blue outline so it no longer looks like a server marker (keep the outline for the serving side, drop the "leading" outline). Add the first-server choice to the existing "confirm the players" screen.
10. Layout: desktop keeps two tiles with "vs" between. At 390px tiles are side by side, each at least 160px wide and 200px tall, score digits at least 72px. Controls row under the tiles: "Undo last point" and "Swap sides", both 48px tall.
11. Accessibility: each tile is a `button` with `aria-label` "Add point for {name}, current score {n}". Score changes are announced through an `aria-live="polite"` region: "{name} {a}, {name} {b}". Serving state is text, not colour only.

Acceptance criteria:
- A scorer sees both names before pressing Start and must choose the first server.
- At every score the pad shows who serves and from which court, correct for singles and doubles.
- Interval notice at 11 in games 1 and 2; change-ends dialog at 11 in game 3.
- On a 390px phone the games score is fully visible at all times.
- After the match ends the header shows the court name or no court text, never "Unknown Court".

#### Item 5. Record a retirement separately from a walkover, on web and mobile
- Priority: P1. Covers: T-16. Related decision: PD-7 (who may do it).
- Screens: web score pad, mobile pad More menu, match lists and public cards that show the result.
- Files: `src/features/scoring/views/ScoringInterfaceView.vue`, `src/features/tournaments/components/WalkoverDialog.vue`, `apps/mobile/src/views/scorer/ScorePadView.vue`, `src/features/public/components/snapshot/ScheduleTab.vue`, `BracketTab.vue`; API match commands (new outcome `retired`, keeps the score at the time).

Spec:
1. Web: replace the "Walkover" menu with one `v-btn variant="text" color="warning" prepend-icon="mdi-flag"` labelled "End match early". It opens a dialog (extend `WalkoverDialog`):
   - Title: "End match early"
   - Step 1, `v-radio-group` "What happened?": "Walkover: one side did not play" (only enabled when no point has been scored) and "Retired: one side stopped during the match" (only enabled once a point has been scored). The option that does not apply is disabled with helper text "Play has started, so this is a retirement." or "No points scored yet, so this is a walkover."
   - Step 2, `v-radio-group` "Who wins?" with the two side names.
   - Summary line, `v-alert type="info" variant="tonal"`: "{winner} wins. {loser} retired at {score list incl. current game}." or "{winner} wins by walkover. No score is recorded."
   - Buttons: Cancel / "Record retirement" or "Record walkover" (`color="warning"`), disabled until both choices are made.
2. Retirement keeps all finished games and the game in play. Display format everywhere: "21-18, 11-9 ret." with the winner marked. Walkover displays "W/O".
3. Status chip values: "Retired" and "Walkover" (neutral chips), distinct from "Completed".
4. Mobile: the More sheet gets one entry "End match early" that opens an Ionic alert flow with the same two questions and the same copy. Shown to account scorers; PIN scorers per PD-7.
5. Toasts: "Retirement recorded. {winner} wins." / "Walkover recorded. {winner} wins."
6. Errors: "Could not record the result. {reason}".

Acceptance criteria:
- Ending a match at 21-18, 11-9 as retired stores and shows "21-18, 11-9 ret." with the chosen winner.
- Walkover cannot be chosen after a point is scored.
- The confirm step names the winner and the loser.
- A phone scorer can record both outcomes (subject to PD-7).

#### Item 6. Public page follows live scoring; the Public Page panel tells the truth
- Priority: P1. Covers: T-05, T-48.
- Screens: `/t/<slug>`, tournament dashboard Public Page panel.
- Files: `services/projector`, `src/composables/usePublishSnapshot.ts`, `src/features/tournaments/components/PublicPagePanel.vue`, `src/features/public/components/snapshot/PublicPageHeader.vue`, `src/features/public/views/TournamentPublicPageView.vue`.

Spec:
1. Logic: every score, result, court assignment, schedule publish and state change republishes the public snapshot without the organizer pressing anything. Target: public page current within 60 seconds. The page refetches on a 30-second interval while the tab is visible and on tab focus.
2. Header "Updated" pill: while the tournament is Live and the snapshot is older than 5 minutes, the pill turns amber (`#F59E0B` text on the dark header, with an `mdi-alert-circle-outline` icon) and reads "Updated {n}m ago. Scores may be behind." Under 5 minutes it stays as today.
3. Panel when the tournament is Draft: chip "Private" (neutral). Text: "This tournament is a draft. The public page goes live when you open registration." The URL is shown but greyed; "Push Update" is replaced by a disabled button "Not public yet". No success toast is possible.
4. Panel when public: chip "Public". Line "Updates automatically. Last update {time}." The button becomes `variant="outlined"` "Update now" (kept as a manual fallback), 44px tall. Toast on success: "Public page updated." On failure: "Public page not updated. {reason}".
5. Panel when Completed: chip "Final" (see item 1).

Acceptance criteria:
- Finishing a match changes `/t/<slug>` within 60 seconds with no organizer action.
- A Draft tournament cannot show "Public page updated".
- A snapshot older than 5 minutes during a live event shows the amber notice.

#### Item 7. Public schedule and bracket show local times, and the match card reads as a scoreline
- Priority: P1. Covers: T-06, D-02.
- Screens: `/t/<slug>` Schedule and Bracket tabs, `/tournaments/<id>/bracket`.
- Files: new `src/utils/dateTime.ts`, `src/features/public/components/snapshot/ScheduleTab.vue` (`extractDate`, `extractTime` assume a "date, time" string but receive ISO), `BracketTab.vue`, `src/features/public/views/PublicBracketView.vue`, `src/composables/usePublishSnapshot.ts`.

Spec:
1. Keep the snapshot value as ISO. Format at render time with rule R1. Group headers: "Sat 28 Nov". Card time: "2:36 PM". Matches with no time stay grouped by status as today (#250).
2. Group header size: `14px`, weight 700, Barlow Condensed, letter-spacing 0.04em, so it is clearly larger than the 11px card time (also closes the open note in AGENTS.md 14.3).
3. Match card layout (both breakpoints): two player rows, each row = name on the left, game scores on the right in a fixed-width tabular column per game.

```
2:36 PM · Court 5 · Round 2                         [LIVE]
Liam Novak                                  21   11
Mateo Kowalski                              18    9
```

   - Winner row: name weight 700 and a small check icon (`mdi-check`, 14px) after the name; loser row at 70% opacity. Winning game numbers weight 700.
   - Remove the centred "vs". Remove the clock icon when there is no time.
   - Placeholder sides read "To be decided" in italic at 60% opacity, not bold "TBD".
   - At 1440 the card content is capped at 720px wide and cards flow in two columns (`v-row` with `cols="12" md="6"`). At 390px one column, names truncate with an ellipsis before scores wrap.
   - Badges: at most time, court (live only), round or pool, and one status chip. Everything else moves out (this is the `/distill` note in AGENTS.md 14.3).
4. Status chips: "LIVE" (amber outline as now), "DONE" becomes "Final".
5. Accessibility: each card has an `aria-label` "{A} versus {B}, {status}, {score}". Times use `<time datetime="ISO">`.

Acceptance criteria:
- No ISO string appears anywhere on `/t/<slug>` or the bracket page.
- A viewer in another time zone sees their local time.
- The winner is distinguishable without colour.
- At 1440 no card is wider than 720px of content.

#### Item 8. Public Bracket tab shows a bracket tree inside the public page
- Priority: P1. Covers: T-17.
- Screens: `/t/<slug>` Bracket tab; `/tournaments/<id>/bracket`.
- Files: `src/features/public/views/TournamentPublicPageView.vue` (`switchTab` pushes to `public-bracket` when `i === 3`), `src/features/public/components/snapshot/BracketTab.vue`, `src/features/public/views/PublicBracketView.vue`, `src/router/index.ts`.

Spec:
1. Remove the route push in `switchTab`. Tab 3 renders `BracketTab` in place like the other tabs. The URL gets `?tab=bracket&category=<id>` so it can be shared.
2. `/tournaments/<id>/bracket` redirects to `/t/<slug>?tab=bracket` (keeping `category`). The old page's "Live Tournament Bracket" title, white app shell and reviews block are no longer reached by spectators.
3. `BracketTab` becomes a tree:
   - Columns per round, left to right, each 240px wide with a 32px gap; match boxes vertically centred between the two matches that feed them; 1px connector lines in `rgba(255,255,255,0.2)` (a horizontal stub out of each box, a vertical joiner, a stub into the next round). Pure CSS on the existing round and match data; no new dependency.
   - Round titles by size of round: "Final", "Semi-finals", "Quarter-finals", "Round of 16", "Round of 32"; otherwise "Round {n}".
   - Match box: two rows, name left, game scores right (same row design as item 7). Winner row weight 700 with a check icon; loser 70% opacity. Remove the status dot beside the first name. Status goes in the box's top line: time ("2:36 PM"), "Live · Court 5" in amber, or "Final".
   - Byes: the box shows the advancing name and "Bye" in the other row at 60% opacity.
   - Empty slots: "Winner of QF2" style text when the feeder is known, else "To be decided".
4. Layout: at desktop the tree is centred and scrolls horizontally only when it exceeds the viewport. At 390px the tab shows one round at a time with a `v-chip-group mandatory` round picker above ("R16", "QF", "SF", "Final") and the selected round's boxes stacked full width; swiping left or right changes round. The page itself never scrolls sideways.
5. Pool-stage divisions with no knockout yet: `EmptyState`-style block, icon `mdi-tournament`, title "Knockout draw not made yet", text "The bracket appears when pool play finishes."
6. States: loading uses the page's existing skeleton; error "Bracket could not be loaded. Pull down or reload to try again."
7. Accessibility: each round is a `section` with an `h3`; each match box has the same `aria-label` pattern as item 7; the round picker chips are 44px tall.

Acceptance criteria:
- Pressing Bracket keeps the public header, division chips and tabs.
- An 8-draw shows three connected columns at 1440 and a round picker at 390.
- The winner of each finished match is marked on the correct row.
- The old bracket URL lands on the public page's Bracket tab.

#### Item 9. One ranking rule on Pools and Standings; no league table for knockout divisions
- Priority: P1. Covers: T-07, T-23.
- Screens: `/t/<slug>` Pools and Standings tabs.
- Files: `src/features/public/components/snapshot/PoolsTab.vue` (sorts locally by wins then point difference, line 77), `StandingsTab.vue`, `src/composables/usePublishSnapshot.ts`, `src/features/public/views/TournamentPublicPageView.vue`, shared ranking in `src/composables/useLeaderboard.ts`.

Spec:
1. Logic: both tabs read the same ranked list from the snapshot. `PoolsTab` stops sorting on its own. Order: match wins, then head-to-head among the tied, then game difference, then point difference. This is what the organizer's tiebreak settings already describe.
2. Tabs by format: pool or round-robin divisions show Schedule, Pools, Standings, Bracket. Knockout-only divisions show Schedule and Bracket only; the Standings tab is not rendered. Registration-open divisions with no matches show no table of zeros; the Standings tab shows "Standings appear after the first results."
3. Column header "MP" is renamed "Pts" with a footnote under the table: "Pts: 2 for a win, 1 for a loss played." Add a "P" (played) column before W-L on desktop; on phone keep #, name, W-L, +/-.
4. Ties: rows level on every criterion show "=" before the rank ("=1") and the footnote "= Level on all tie-breaks." The top-row highlight is applied only when rank 1 is not shared.
5. Provisional marker: while a pool has matches left, the pool title shows a chip "In play" and ranks are shown without gold, silver or bronze colours (CP-024).
6. Accessibility: tables are real `<table>` elements with `<th scope="col">`; rank colours are decoration only.

Acceptance criteria:
- Riverside Men's Singles Pool B shows the same order on both tabs, with Rohan Lim (+6) above the players on -2.
- Summit Grand Prix Men's Singles (knockout) has no Standings tab.
- "MP" no longer appears.

#### Item 10. Pool to knockout draw crosses pools, and unbreakable ties ask the organizer
- Priority: P1. Covers: T-08. Decision: PD-3.
- Screens: Categories, "Advance to elimination" dialog.
- Files: `services/api/src/matches/bracket-service.ts`, `src/features/tournaments/components/AdvanceToEliminationDialog.vue`.

Spec:
1. Logic: with two pools the semi-finals are A1 v B2 and B1 v A2. With more pools, winners are seeded first, runners-up placed in the opposite half from their own pool's winner.
2. The advance dialog shows a preview list before confirming: "Semi-final 1: A1 Anders Lee / Rohan Lim v B2 Jonas Rossi / Mateo Kowalski". Heading "Knockout draw preview".
3. When teams are level on every tie-break for a qualifying place, the dialog blocks confirm and shows a `v-alert type="warning" variant="tonal"`: "Pool A: 3 teams are level on wins, games, points and head-to-head. Choose who advances." Below it a `v-select multiple` limited to the number of places, labelled "Advancing from Pool A", and a text button "Draw lots" that picks at random and fills the select. The choice and method ("chosen by organizer" or "drawn by lot") are written to the audit trail.
4. Confirm button: "Create knockout draw", disabled while any tie is unresolved.

Acceptance criteria:
- Summit Masters Men's Doubles semi-finals pair A1 with B2 and B1 with A2.
- A full three-way tie cannot advance without the organizer choosing or drawing lots.

#### Item 11. Re-Schedule orders rounds correctly
- Priority: P1. Covers: T-09. Logic-only, one design line.
- Files: `src/composables/useMatchScheduler.ts`, `src/features/tournaments/dialogs/AutoScheduleDialog.vue`.

Spec:
1. Logic: a match is never planned earlier than the planned end of both feeder matches plus the rest time from settings. Matches still on court count as ending at now plus the remaining estimate.
2. The "Draft Ready" block adds one line when a later round had to wait: "Finals start after their semi-finals, with {n} min rest." If the scheduler cannot place every match, the block turns amber: "{n} matches could not be placed. Add court time or shorten matches."

Acceptance criteria:
- No final or semi-final is planned at or before its feeder matches.
- Spread uses the free courts; categories are not collapsed into one time slot.

#### Item 12. Publish the schedule from Match Control
- Priority: P1. Covers: T-10.
- Screens: Match Control (Re-Schedule dialog, Ready Queue, Alerts), Categories schedule dialog.
- Files: `src/features/tournaments/dialogs/AutoScheduleDialog.vue`, `src/features/tournaments/views/MatchControlView.vue`, `src/features/tournaments/components/AlertsPanel.vue`, `ReadyQueue.vue`, `CategoryRegistrationStats.vue`.

Spec:
1. One dialog, one name. Title is "Schedule matches" when nothing is published for the selection and "Re-schedule matches" when something is. The same title is used from Categories and from Match Control. The toolbar button on Match Control reads "Schedule" or "Re-schedule" to match.
2. Dialog actions after a draft exists, in both entry points: "Cancel" (text), "Re-run draft" (outlined), "Publish {n} matches" (primary). Before a draft: "Cancel", "Create draft" (primary).
3. Replace the two blue info banners with one line of helper text under the title: "Creates a draft. Players see times only after you publish." Drop "Safe defaults: this reflow…" and "never auto-publishes…"; say "Matches on court or finished are not moved." as helper text under the start time.
4. After publishing: dialog closes, toast "Schedule published for {n} matches."
5. Alert row "25 matches blocked from assignment" becomes a real button row: title "{n} matches have no published time", sub-text "Publish the schedule to assign courts.", trailing button "Publish schedule" which opens the dialog with all affected categories preselected. If a draft already exists the button publishes after a confirm (R3): title "Publish schedule?", body "{n} matches get their planned time. Players and the public page see them.", button "Publish".
6. Ready Queue row reason shortens to one line: "Needs a published time". The orange two-line "Publish schedule first • Missing planned time" is removed. The queue header shows a single link button "Publish schedule" when every waiting match is blocked for that reason.
7. Empty assign dialog ("No matches ready to assign") gets the reason and the action: "No matches are ready. {n} are waiting for a published time." with a button "Publish schedule".
8. States: Publish button shows `loading` while saving; on failure toast "Schedule not published. {reason}" and the dialog stays open.
9. Phone: dialog is full screen (`fullscreen` at `xs`), actions in a sticky footer, buttons 44px tall, primary last and full width.

Acceptance criteria:
- An organizer can go from "25 matches blocked" to an assigned court without leaving Match Control.
- The same dialog title and buttons appear from Categories and Match Control.
- Clicking the alert row does something.

#### Item 13. After "Create Tournament" the creator lands on the new dashboard
- Priority: P1. Covers: T-11. Logic-only.
- Files: `src/features/tournaments/views/TournamentCreateView.vue`, `src/router/index.ts`, auth store (refresh memberships from `GET /me` before navigating).

Spec: refresh the session's memberships, then go to `/tournaments/<newId>`. One toast only: "Tournament created." The "That page is for tournament staff." toast must not appear for the creator.

Acceptance criteria: finishing the wizard shows the new tournament's dashboard with no error toast and no reload.

#### Item 14. Partner keys screen for org admins
- Priority: P1. Covers: T-12.
- Screen: `/org/profile`, new tab "Integrations" after Sponsors. Visible to org owner and admin only.
- Files: `src/features/org/views/OrgProfileView.vue`, new `src/features/org/components/PartnerKeysPanel.vue`, new store `src/stores/partnerCredentials.ts`, calls to `/v1/orgs/{orgId}/partner-credentials`.

Spec:
1. Panel heading "Partner keys". Intro text: "Keys let a facility system such as CourtReserve read or update your tournaments. Give each partner its own key."
2. Primary button top right: "Create key".
3. List: `v-data-table` on desktop with columns Name, Access, Created, Last used, Status, actions. At 390px each key is a `v-card` with the name as title, access and status chips, "Created 28 Nov 2026 · Last used 2h ago", and the two action buttons full width.
   - Access chips: "Read only", "Read and sync", "Full manage".
   - Status chips: "Active" (green 700 text on tint), "Revoked" (slate).
   - Key value is never shown in the list; show the prefix only, e.g. "cmk_live_3f9a…".
   - Row actions: "Rotate" (outlined), "Revoke" (text, `color="error"`). Revoked rows have no actions.
4. Create dialog (R3): title "Create partner key". Fields: "Key name" (`v-text-field`, required, max 60, hint "For example: CourtReserve, front desk"), "Access" (`v-radio-group`, three options each with a one-line description: "Read only: tournaments, matches, courts and events." / "Read and sync: also create and update courts, court blocks and players." / "Full manage: also delete what it created."). Buttons Cancel / "Create key". Validation message: "Enter a name for this key."
5. Secret shown once: after create or rotate, a persistent dialog: title "Copy your key now", `v-alert type="warning" variant="tonal"` "This is the only time the key is shown. Store it somewhere safe.", the key in a read-only `v-text-field` with monospace text and an append button "Copy" (toast "Key copied"), a `v-checkbox` "I have saved this key", and a "Done" button disabled until ticked.
6. Rotate confirm: title "Rotate this key?", body "The current key stops working at once. The partner must switch to the new key.", button "Rotate key" (`color="warning"`).
7. Revoke confirm: title "Revoke this key?", body "{name} loses access at once. This cannot be undone.", button "Revoke key" (`color="error"`).
8. Empty state (`EmptyState`): icon `mdi-key-variant`, title "No partner keys yet", text "Create a key to connect a facility system.", action "Create key".
9. Loading: `v-skeleton-loader type="table-row@3"`. Error: `v-alert type="error"` "Partner keys could not be loaded." with a "Try again" button.
10. Footer link: "Partner API guide" to the existing quickstart doc.
11. Accessibility: every icon-less action is a text button; the secret field has label "Partner key"; all buttons 44px on phone.

Acceptance criteria:
- An org admin can create, name, scope, rotate and revoke a key without the API.
- The secret is visible exactly once and can be copied.
- Organizers, scorers and players do not see the Integrations tab.

#### Item 15. Signed-in players can check themselves in
- Priority: P1. Covers: T-13. Decision: PD-4.
- Screens: web `/tournaments/<id>/self-checkin`, mobile `/player/check-in`.
- Files: `src/features/checkin/views/SelfCheckInView.vue`, `src/features/checkin/composables/useSelfCheckIn.ts`, `apps/mobile/src/views/player/CheckInView.vue`, API read permission for a registered player on their own tournament.

Spec (recommended default):
1. Signed-in player with an entry in this tournament, check-in window open: a single card. Heading "Check in to {tournament}". List of the player's entries (event, partner). Primary button "Check in" (`size="x-large"`, full width on phone). After success: green check icon, "You are checked in.", "Bib {n}" if assigned, and "Your first match: {event}, {time}" when known. Doubles: "This checks in you only. Your partner checks in separately." (matches item 26).
2. Window not open: "Check-in opens at {time} on {day}." No button.
3. Already checked in: the success state with "Checked in at {time}".
4. Signed in with no entry: "We could not find an entry for {email} in this tournament. See the front desk."
5. Signed out: two choices, "Sign in to check in" (primary) and, below a divider, "Front-desk kiosk" with the PIN field (label "Front-desk PIN", helper "For volunteers at the desk"). The kiosk is no longer the only content.
6. Errors: never show "The caller is not allowed to perform this operation." Map 403 to state 4, other failures to "Check-in is not available right now. See the front desk."
7. Layout: single centred column, max width 480px, same on desktop and phone.

Acceptance criteria:
- Olivia Outsider, signed in after registering, checks herself in from her phone with one tap.
- No raw permission error text is shown to a player.

#### Item 16. Register button and entry facts on a registration-open public page
- Priority: P1. Covers: T-14.
- Screen: `/t/<slug>` when the tournament state is Registration Open.
- Files: `src/features/public/components/snapshot/PublicPageHeader.vue`, `src/features/public/views/TournamentPublicPageView.vue`, `src/composables/usePublishSnapshot.ts` (add deadline and entry counts to the snapshot).

Spec:
1. Status chip reads "Registration open" (not "Upcoming"). After the deadline or when closed: "Registration closed". Before opening: "Upcoming".
2. Header gets one action row under the date and venue: primary button "Register" linking to `/tournaments/<id>/register` (signed-out users go through sign-in and return). Solid amber `#F59E0B` background with dark text `#0F172A` (8.3:1), 48px tall, Barlow Condensed 600. At 390px it is full width; at desktop it is auto width, left aligned under the meta row.
3. Beside or under the button, one line: "Entries close Fri 8 Jan, 6:00 PM" when a deadline exists; within 48 hours of the deadline the line is amber and reads "Entries close in {n} hours".
4. Division chips show the entry count when the organizer has entries public: "Mixed Doubles · 6 entered".
5. Schedule tab empty state for this state: icon `mdi-calendar-clock`, title "Draw and schedule come later", text "Times are published after registration closes."
6. Registration closed: the button is replaced by the text "Registration is closed." No disabled button.
7. Signed-in player who already entered: the button reads "View my entry" and links to the player dashboard.
8. Accessibility: the button is a link with visible focus ring; the deadline uses `<time>`.

Acceptance criteria:
- `/t/lakeside-winter-cup-2027` shows a Register button that leads to the registration form.
- The chip says "Registration open".
- A closed tournament shows no Register button.

### P2

#### Item 17. Match Control: hold a released match, readable cards, queue order, phone density
- Priority: P2. Covers: T-18, T-47, D-04.
- Files: `src/features/tournaments/views/MatchControlView.vue`, `src/features/tournaments/components/CourtCard.vue`, `ReadyQueue.vue`, `AlertsPanel.vue`, `CourtGrid.vue`.

Spec:
1. Logic: one assignment request per match (no duplicate calls on load).
2. Release with Auto-assign on: the existing release dialog adds a `v-checkbox`, ticked by default: "Hold this match (do not auto-assign it again)". A held match shows a chip "On hold" in the queue with a text button "Resume". Toast: "Court {n} released. {match} is on hold."
3. Court card names: doubles names wrap to two lines per side (`white-space: normal`, max 2 lines) and are never cut mid-pair. Show games won as small figures before the current points: "1  11" / "0  9", with a header row "G" and "Pts". Remove the ambiguous "G2" label.
4. Queue rows: names wrap to two lines; category code chip fully visible (fix the clipped "MS #2" / "W" circles by giving the chip `flex-shrink: 0`). Default order: planned time, then round, then match number.
5. Phone (below 600px): free courts render as one compact row each inside a single card ("Court 2 · Free · [Assign]", 48px tall). Only courts with a match use the full card. The Ready Queue moves above the free-court list. Alerts collapse identical "Court N available" rows into one: "{n} courts free".
6. Live court cards: replace the 4px coloured left border with a 1px full border in the status colour plus the existing status chip (D-01).

Acceptance criteria:
- Releasing a match with the box ticked leaves it unassigned until "Resume".
- No doubles name is truncated with "…" at 1440.
- On a 390px phone the Ready Queue is reachable within two screen heights.
- Console shows no `VERSION_CONFLICT` or `ALREADY_ASSIGNED` from auto-assign on load.

#### Item 18. Categories page shows the true stage and counts
- Priority: P2. Covers: T-19, T-20, D-08.
- Files: `src/features/tournaments/components/CategoryRegistrationStats.vue`, `src/composables/useCategoryStageStatus.ts`, `src/composables/useMatchScopeLabels.ts`.

Spec:
1. Logic: stage comes from match data (CP-037): published times mean "Scheduled", any match on court or finished means "In play", all finished means "Done". "Total Players" counts people. "Bracket readiness" uses the draw size ("8 / 8"); a category with no cap shows the entry count only, never "0 / ∞".
2. Scope label: knockout matches read "{Event} · {Round name}" ("Men's Singles · Semi-final"). "Pool {n}" is used only for pool matches and uses the pool's letter. Never "Pool 0".
3. Card simplification: keep the stepper and one full-width action button. Remove the top-right stage chip and the blue callout with its own link. The button label is the next step: "Schedule matches", "Publish schedule", "Open Match Control", "View results".
4. Stat tiles on this page use one neutral surface with coloured numbers only for exceptions (Pending approval above zero in amber).

Acceptance criteria:
- A category with a published schedule and a match on court reads "In play".
- Live View shows no "Pool 0".
- Each card names the next step once.

#### Item 19. Leaderboard is per event by default and fits a phone
- Priority: P2. Covers: T-21, D-06.
- Files: `src/components/leaderboard/LeaderboardTable.vue`, `LeaderboardFilters.vue`, `LeaderboardSummary.vue`, `src/features/tournaments/views/` leaderboard view.

Spec:
1. Default view is one event. A `v-chip-group mandatory` (or `v-tabs` at desktop) lists the events; the first is selected. A last option "All events" keeps the combined list for organizers who want it, with the helper text "Combined list. Ranks across different events are for reference only."
2. "Current Leader" card shows only in a single-event view. In "All events" it is hidden.
3. Tie chip appears only on rows that are actually level with another row, and reads "Tied". Tapping it opens the existing `TiebreakerTooltip`.
4. Columns: #, Participant, P (played), W, L, Pts, +/-. "MP" is renamed "Pts" and the "Played" column becomes "P". The explainer line under the table: "Pts: 2 for a win, 1 for a loss played."
5. Phone: one page title only ("Leaderboard", `h1`) with a single back arrow; "Updated 2:57 PM" on its own line below; Export and Refresh move into one overflow menu (`mdi-dots-vertical`, 44px). Summary tiles become one row of three compact figures. Table columns on phone: #, Participant, W-L, Pts. The Category column is dropped because the event is chosen above. Eliminated players stay in the list at 70% opacity with the text "Out" after the name (not colour only; current grey fails contrast).
6. Empty: "No results yet. Standings appear after the first finished match."

Acceptance criteria:
- Opening the leaderboard shows one event's ranking.
- No "Tie" chip on rows that are not tied.
- At 390px nothing overlaps and no chip is clipped.

#### Item 20. Remove raw IDs and developer wording from organizer screens
- Priority: P2. Covers: T-22, T-33, label parts of T-50, D-09.
- Files: `services/api/src/matches/commands.ts` (audit text), `src/components/admin/AuditLogViewer.vue`, `src/features/tournaments/views/TournamentDashboardView.vue` (line 812 "Match ID"), `MatchControlView.vue` (line 1565), `src/features/scoring/components/ScoreCorrectionDialog.vue`, `src/features/scoring/views/MatchListView.vue` (line 651), `src/features/reviews/views/AdminReviewsView.vue` (line 86), tournament header component.

Spec:
1. Activity and audit text use names: "Men's Singles R1 M3 finished. Liam Novak beat Anders Lee 15-21, 21-14, 21-18." Operator shows the person's name and role label: "Dana Scorer (Scorekeeper)", "Front-desk PIN (Check-in)". Role labels: Club admin, Organizer, Scorekeeper, Check-in.
2. Match reference everywhere is the short code already used in the All Matches table ("MS5", "XD12"). Remove the "#01M8H…" line, "ID: 01M8H91F…" and "Match ID: …" rows. For support, the full ID is available from the row's overflow menu as "Copy match ID" (toast "Match ID copied").
3. Remove the chip "Planned time uses plannedStartAt".
4. Score correction dialog header: eyebrow "{Event} · {Round} · {code}" ("Men's Doubles · Round 1 · MD3"). Title bar uses the surface colour with dark text and an amber icon, not a solid orange bar. "Original entry" becomes one line: "First entered 2:40 PM". Winner chips in game rows are removed (the winning number is bold); this fixes the clipped "Sebastian Mor".
5. `/admin/reviews` eyebrow reads "Platform admin".
6. Sport label is capitalised ("Badminton") wherever shown.

Acceptance criteria:
- No 26-character ID is visible on the dashboard, audit trail, Match Control, match list or correction dialog.
- No role appears as "org:admin" or "tournament:scorekeeper".
- "Webapp Admin" and "plannedStartAt" do not appear in the UI.

#### Item 21. One public home per tournament, and a working player search
- Priority: P2. Covers: T-24, T-25. Decision: PD-5.
- Files: `src/router/index.ts`, `src/features/public/views/PublicScheduleView.vue`, `TournamentLandingTemplateView.vue`, `PublicScoringView.vue`, `PlayerSearchView.vue`, `OrgPublicHomeView.vue`.

Spec:
1. T-24 logic: `/find` returns players from public tournaments. Until it has data for a signed-out visitor, the empty state must not claim "No players registered yet". Copy: before typing, "Search for a player by name."; no match, "No player found for "{query}". Check the spelling or try the surname only."
2. T-25 (recommended default): `/t/<slug>` is the only spectator page. `/tournaments/<id>/schedule`, `/landing`, `/bracket` and `/score` redirect to the matching tab of `/t/<slug>`. Venue-screen views stay but are reached only from the organizer's "Share & Stream" menu: schedule display (`?view=display`), overlays, OBS, champions.
3. Display mode removes the text "Bracket: /tournaments/…" and shows a QR code with the caption "Scan for live scores" pointing to `/t/<slug>`.
4. Any remaining progress figure counts all matches in the tournament ("18 of 52 played"), not only published ones.

Acceptance criteria:
- A spectator following any old link ends on `/t/<slug>`.
- `/find` lists players or shows the search prompt, never a false "0 total".
- No raw URL path is printed on a display view.

#### Item 22. Player experience on the web: landing page, menu, registration form, account page
- Priority: P2. Covers: T-26, T-27, T-28, T-40.
- Files: `src/router/index.ts` (post-login route, `/profile`, `/preferences`), `src/components/navigation/AppNavigation.vue`, `src/components/layout/AppLayout.vue`, `src/features/registration/views/SelfRegistrationView.vue`, `src/composables/usePlayerCandidatePicker.ts`, new `src/features/auth/views/AccountView.vue`.

Spec:
1. Landing: an account with no staff role lands on `/dashboard` (player dashboard) after sign-in and sign-up. `/tournaments` for such an account shows `EmptyState`: title "You are not running any tournaments", text "Looking for your matches? Open your player dashboard.", action "My dashboard".
2. Menu: nav groups with no visible items are not rendered (no empty "DAY OF", "PREPARE", "SHARE & STREAM" headers). A player on `/register`, `/player` or `/bracket` pages sees only Overview, Tournaments, Help Center, Logout.
3. Role label in the user menu: "Player" for accounts with no staff role (never "Viewer").
4. Registration form:
   - Prefill first name, last name and email from the account. Email is read-only with the hint "From your account".
   - Category choice uses `v-checkbox` items bound with `v-model` to an array, so the first click always registers. Each item shows the event name and fee if any.
   - Choosing a doubles event reveals a partner block under that item: "Partner's name" (required) and "Partner's email (optional)", with the hint "Your partner gets the entry on their account if the email matches." A second option `v-checkbox` "I need a partner" hides the fields.
   - Do not call the staff-only player lookup for players (removes the 403).
   - Submit button "Submit entry". Success page: "Entry sent" with the list of events and "The organizer will confirm your entry." Errors under fields: "Enter your first name.", "Choose at least one event.", "Enter your partner's name or tick 'I need a partner'."
5. Account page at `/profile` (and `/preferences` redirects to it). User menu gains "Account" above Help Center. One column, max 640px, three `v-card` sections:
   - "Your details": First name, Last name (editable), Email (read-only). Button "Save changes". Toast "Details saved."
   - "Password": button "Change password" which starts the existing reset flow. Text: "We email you a link to set a new password."
   - "Alerts": `v-switch` rows "Match called to court", "Schedule changes", "Check-in open", "Results". Helper: "Push alerts need the CourtMastr app. Email alerts are sent to {email}." If email alerts are not supported yet, show the switches disabled with "Set alerts in the CourtMastr app, Me tab." and do not pretend they save.
   - Phone: same order, full width, buttons 44px.

Acceptance criteria:
- A new sign-up lands on the player dashboard.
- No empty nav group headers for any role.
- The registration form is prefilled, the first tick sticks, Mixed Doubles asks for a partner, and the console shows no 403.
- `/profile` opens an Account page where the name can be changed.

#### Item 23. Volunteers can enter a short tournament code on the mobile PIN screen
- Priority: P2. Covers: T-29. Decision: PD-6.
- Files: `apps/mobile/src/views/scorer/PinEntryView.vue`, `src/features/tournaments/components/PublicPagePanel.vue` and `TournamentSettingsView.vue` (Volunteer Access panel), API PIN sign-in.

Spec (recommended default):
1. Each tournament has a 6-character join code (letters and digits without 0, O, 1, I, L), shown as "SGP-4K7". The API accepts the join code, the slug, or the internal ID.
2. Volunteer Access panel shows "Tournament code SGP-4K7" in large monospace text with a "Copy code" button beside the existing "Copy link" and "Copy PIN". The QR code keeps working as today.
3. Mobile screen: field label "Tournament code", placeholder "For example SGP-4K7", `autocapitalize="characters"`, `autocorrect="off"`; the hyphen is inserted automatically. Second field "Scorer PIN", `inputmode="numeric"`, masked. Above the fields, a full-width outlined button "Scan QR code". Helper under the code field: "On the organizer's volunteer sheet."
4. Errors are specific: "No tournament matches that code." / "That PIN is not right for {tournament name}." / "Enter the tournament code and the scorer PIN."
5. Both fields have visible labels at all times (the screenshot shows floating labels with no input outline; give inputs `fill="outline"`), 48px tall.

Acceptance criteria:
- A volunteer can start scoring by typing 6 characters and the PIN.
- The slug also works.
- Each failure says which field is wrong.

#### Item 24. Platform and club admin screens: correct numbers, roles, and club context
- Priority: P2. Covers: T-30, T-31, T-32, T-34.
- Files: `src/features/super/views/SuperDashboardView.vue`, super users view, `src/features/tournaments/views/` list, `src/features/players/views/PlayersListView.vue`, `src/features/org/views/OrgProfileView.vue`.

Spec:
1. Logic: dashboard counters match the lists below them (T-30). Users list shows each user's highest role: Platform admin, Club admin, Organizer, Scorekeeper, Check-in, Player (T-31), plus a "Club" column.
2. Platform admin lists show the club: tournament cards get a line under the title "Summit Badminton Club"; `/players` gets a "Club" column and a club filter (`v-select`, label "Club", default "All clubs"). Win rate with no matches reads "No matches" (not "— win rate").
3. Tournament title on cards: at most two lines with ellipsis and a `title` attribute; the card grid uses `cols="12" sm="6" lg="4"` so titles are not squeezed into a narrow column at 1440.
4. `/org/profile` for a platform admin shows a club picker at the top (`v-select`, label "Viewing club") and a notice "You are viewing {club} as platform admin."
5. Members tab: show email under the name; role chips with capitals; platform admins are not listed as club members. Add a second list "Tournament volunteers" with scorekeeper and check-in accounts and the tournament they belong to. Empty: "No volunteers have accounts. Volunteers can also use a PIN."
6. Tournaments tab: one status chip per row using the lifecycle label ("Live", "Completed", "Registration open"); drop the extra "ACTIVE" chip; "Badminton" capitalised.

Acceptance criteria:
- Counters equal the list totals.
- No staff user shows as "Viewer".
- Every admin-level row says which club it belongs to.
- Members show emails; volunteers are listed.

#### Item 25. Limit what a shared PIN can change; stop background permission errors
- Priority: P2. Covers: T-36, T-39. Decision: PD-7.
- Files: `src/features/scoring/views/MatchListView.vue`, `ScoringInterfaceView.vue`, `src/features/volunteer/views/`, stores that load players and registrations for scorer roles; API role checks.

Spec (recommended default):
1. PIN scorers can: start a match, score by rally, undo, swap sides, confirm games, end the match. They cannot: open "Correct" on finished matches, use Manual Entry, or record walkover or retirement.
2. For PIN scorers the "Correct" button is not rendered. Finished matches show the result only. Where Manual Entry or "End match early" would be, show one line: "Need to fix a result or record a walkover? Ask the organizer."
3. Account scorekeepers keep Manual Entry and "End match early". Corrections of finished matches stay with organizers and club admins; account scorekeepers see "Correct" only for matches they finished in the last 10 minutes (covers slips of the finger).
4. Logic (T-39): scorer and PIN sessions do not request `/players` or `/registrations`; names come from the match payload. No 401 or 403 in the console on scorer pages.

Acceptance criteria:
- A PIN session shows no "Correct", "Manual Entry" or "End match early".
- The API rejects those actions for the PIN role.
- Scorer pages load with a clean console.

#### Item 26. Check-in desk: per-player check-in, name suggestions, consistent times, fuller kiosk
- Priority: P2. Covers: T-42, T-43, T-44, T-45.
- Files: `src/features/checkin/components/RapidCheckInPanel.vue`, `BulkCheckInPanel.vue`, `CheckInHistoryPanel.vue`, `CheckInRow.vue`, `src/features/checkin/composables/useFrontDeskCheckInWorkflow.ts`, `useCheckInHistory.ts`, `checkInSearchUtils.ts`, `src/features/checkin/views/FrontDeskCheckInView.vue`.

Spec:
1. Per-player check-in: checking in one member of a pair marks only that player. The pair's entry shows "1 of 2 here" (amber chip) until both are in, then "Checked in". Each player gets their own bib. The toast after checking in one partner offers the other: "Chloe Lim checked in. Partner Daniel Okafor is not here yet." with an action "Check in partner too".
2. Counters use people everywhere: "9 of 17 players checked in · 53%". The same number is used in the header, Bulk and History.
3. Suggestions: the quick input becomes a `v-autocomplete` (`auto-select-first`, `hide-no-data` off, `menu-icon=""`). From 2 characters it lists up to 8 matches: name in bold, then event and partner, then status chip. Arrow keys move, Enter checks in the highlighted player, Escape clears. Checked-in players appear last with the chip "Checked in" and are not selectable. No match: "No player matches "{text}"." The red "Multiple participants match this name" toast is no longer needed.
4. Undo: the "Undo last check-in" button stays enabled until the next check-in (no 5-second limit), 44px tall. Recent Check-ins loads the last 10 from history on page load so it survives a reload.
5. Times (logic): all tabs format with rule R1 from the stored instant, so Recent and History agree. History's actor column shows the person's name or "Front-desk PIN".
6. Kiosk (PIN) view shows the same header counter and the same "Next 30 minutes" list as the account view. Remove "Back to tournament dashboard" for PIN sessions. In "Next 30 minutes", players already checked in show a green "Checked in" chip and no button.
7. Bulk rows: replace the 4px green left border with a light green row tint and the "Checked In" chip (D-01). The row checkbox is hidden for players already checked in. Each checkbox has `aria-label` "Select {name}".
8. Phone: title "Check-in" is never truncated (drop the logo from this row at `xs`), rows show time and court on a second line, all buttons 44px.

Acceptance criteria:
- Checking in Chloe Lim leaves Daniel Okafor not checked in.
- Typing "Chl" shows Chloe Lim in a list; Enter checks her in.
- The same check-in shows the same time on both tabs.
- Header, Bulk and History show the same checked-in count.

#### Item 27. Accessibility and phone layout pass
- Priority: P2. Covers: T-51, T-52, T-53, T-54, T-41, D-01, D-05, D-07.
- Files: `src/plugins/vuetify.ts`, `src/components/layout/AppLayout.vue`, `VolunteerLayout.vue`, `src/components/navigation/GlobalSearch.vue`, `src/features/registration/views/RegistrationManagementView.vue`, `MatchControlView.vue`, `CourtCard.vue`, `PublicPagePanel.vue`, `FrontDeskCheckInView.vue`, `TournamentDashboardView.vue`, `apps/mobile/src/views/scorer/ScorePadView.vue`, and the side-stripe files listed in D-01.

Spec:
1. Touch targets (R4): at the `xs` breakpoint the following become at least 44px tall: Score, Correct, Filters, Check In, Undo last check-in, Assign, Release court, Push Update / Update now, header Login. Registrations row edit icons become `v-btn icon size="44"` with `aria-label` "Edit {name}". Implement with a display-aware default (`size` bound to `xs ? 'default' : 'small'`) or a global `xs` style `min-height: 44px` on `.v-btn`.
2. Contrast (R5): apply the token changes. Specific fixes: login subtitle and "Manage and view tournaments" use `#64748B`; "vs" uses `#475569`; Draft chip uses slate text `#475569` on `#E2E8F0`; "Enter Match Control" button uses `#C2410C`; live strip uses `#15803D`; chips "Registration Open", "Completed", "Live" use the 700 text shades.
3. Names and headings: one `<h1>` per page on the tournament dashboard (tournament name), Match Control ("Match Control") and Check-in ("Check-in"). Registrations: row checkboxes `aria-label` "Select {participant}", header checkbox "Select all on this page", the three filters get visible labels "Category", "Status", "Sort". Match Control: category select labelled "Category"; view toggle buttons `aria-label` "Command Center view" and "All matches view" with `aria-pressed`. Volunteer PIN field has a visible label "Volunteer PIN".
4. Volunteer header at 390px: one row with 16px side padding: eyebrow "Volunteer mode" above the tournament name (one line, ellipsis), role chip on the right with its full text ("Scorekeeper", "Check-in"); if space runs out the chip drops below, it is never clipped.
5. Signed-in phone header: global search collapses to a 44px icon button (`mdi-magnify`, `aria-label` "Search") that opens the search full width; no empty outlined box.
6. Registrations on phone: the six stat tiles become a 3x2 grid of compact figures (number over label, 64px tall); below 600px the table becomes a list: name(s) on one or two lines, event and status chip beneath, checkbox left, edit button right.
7. Side stripes (D-01): replace each coloured left border wider than 1px with a 1px full border in the status colour, a row tint, or a leading status dot or icon. No information may be carried by the stripe alone.
8. Mobile pad (T-41): the previous-games line follows the sides as shown ("18-21, 22-20" after a swap) and is prefixed "Games:"; the top strip shows court and event (the code has the element, it is empty when the match payload lacks the names: fill it); interval notice at 11 in games 1 and 2 as a 4-second toast "Interval. 60 seconds."

Acceptance criteria:
- No tappable control under 44px on the listed phone screens.
- All listed text and chip pairs measure 4.5:1 or better.
- An automated axe scan of Registrations, Match Control, Check-in and the tournament dashboard reports no unnamed form control and one `h1` each.
- No coloured side border wider than 1px remains in `src/` (`grep -rn "border-left: [2-9]px" src`).

### P3

#### Item 28. Small polish: not-found page, create wizard copy, reports, page titles, partner API order
- Priority: P3. Covers: T-35, T-46, T-49, rest of T-50.
- Files: `src/router/index.ts`, new `src/features/public/views/NotFoundView.vue`, `src/features/tournaments/views/TournamentCreateView.vue`, `ManageSeedsDialog.vue`, `CategoryManagement.vue`, `src/features/reports/`, partner API middleware.

Spec:
1. Not found: the catch-all route renders a page, not a redirect. `EmptyState`: icon `mdi-compass-off-outline`, title "Page not found", text "The link may be old or mistyped.", actions "Go to home" (primary) and, when signed in, "My dashboard". Page title "Page not found · CourtMastr".
2. Create wizard: the date error shows once, under End date: "End date must be on or after the start date." Step 2 "Continue" stays disabled with helper text beside it: "Add at least one category to continue." Step 2 or 3 asks "Scoring format" with a `v-select` (default "3 games to 21, rally point (BWF)"). "Setup Category" opens a dialog titled "Set up category".
3. Manage Seeds: while names load show `v-skeleton-loader type="list-item@5"`, never "Unknown".
4. Reports: matches finished by manual entry have no start time, so durations are missing. Text changes to "Durations need matches scored live. {n} of {total} matches have timing." When some have timing, show figures for those.
5. Staff page titles: "{Page} · {Tournament} · CourtMastr" (for example "Match Control · Summit Grand Prix 2026 · CourtMastr"), set in the router `afterEach`.
6. Partner API (logic): check key scope before validating the body, so a read key always gets 403 on a write.

Acceptance criteria:
- `/nonexistent/page` shows "Page not found" and keeps the URL.
- The date error appears once.
- Seeds dialog never shows "Unknown" during load.
- A read key posting any body to a write route gets 403.

---

## Part 5. Items that need a product decision

| ID | Item | Question | Recommended default |
|---|---|---|---|
| PD-1 | 1 | May a Completed tournament be reopened, and by whom? | Yes. Organizers and club admins can reopen to Live at any time; the action is audited. Player stats aggregated at completion are recalculated when it is completed again. The confirm dialogs ship regardless of this decision. |
| PD-2 | 2 | How does a roster player entered by the organizer get tied to an account? | Link automatically when the account's verified email equals the roster email. Add a player code as the fallback for different emails. Do not let a player claim a record by name alone. |
| PD-3 | 10 | What happens when pool teams are level on every tie-break? | Block the advance and make the organizer choose or press "Draw lots"; record the method in the audit trail. |
| PD-4 | 15 | Is self check-in by a signed-in player allowed, or is check-in desk-only? | Allow it when the organizer has "Self check-in" on for the tournament (default on), inside the check-in window. Each player checks in for themselves only. |
| PD-5 | 21 | Keep the separate public schedule, landing, bracket and score pages? | No. Redirect them to `/t/<slug>`. Keep display, overlay, OBS and champions views as venue-screen tools reached from Share & Stream. |
| PD-6 | 23 | What do volunteers type as the tournament code? | A 6-character join code per tournament (shown as "SGP-4K7"); also accept the slug and the internal ID. |
| PD-7 | 5, 25 | What may a shared-PIN scorer do beyond rally scoring? | Rally scoring only. No corrections of finished matches, no manual entry, no walkover or retirement. Account scorekeepers get manual entry and "End match early"; corrections of older results stay with organizers. |

Items 1, 2, 5, 10, 15, 21, 23 and 25 are the ones blocked or shaped by these decisions. All other items can be built from this document as written.
