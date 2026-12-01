# Spec 07: Slice 7, migration, both rehearsals, and deleting the old paths

Planner spec for the builder and the verifier. Base: `master` with slices 3, 4 and 5 merged (slice 6, screen polish, is independent). This file was first saved as spec 06; the approved delivery plan numbers migration as slice 7.
Read first: `services/migrate/README.md` and `RUNBOOK.md`, the proposal file section "Migration and reconciliation" and both rehearsals, and `docs/architecture/aws/COMPETITION_CORE.md` ("Registration-keyed code each slice deletes").
Facts were read on `master` at ad1cb44 on 2026-12-01. Re-check section 2 when this slice starts, because slices 3b, 4b and 5 change the transform.

**This slice does not cut over.** It ends with a report RamC can decide on. No production table, no DNS, no Firebase shutdown.

## 1. Goal

The migration writes everything the rebuilt core reads, so a migrated tournament behaves exactly like a new one. Both rehearsals run as scripts against the API, on fresh data and on migrated data, at one recorded commit. The reconciliation is clean. The registration-keyed code that nothing uses any more is gone.

Done when the acceptance report of section 7 exists with every line green or with a named gap.

## 2. What the transform does today

| Item the core reads | Transform today | Gap |
|---|---|---|
| Person per roster player | Global players mapped and merged (`transform/identity.ts`); a roster row without one keeps its roster id (open item R3) | Close R3 |
| Attendance per person per day | Written (`transform/tournaments.ts:287`) | None |
| Person bibs | Written with attendance | None |
| Venue, venue use, courts under the venue | Written; venue id equals the tournament id; `TRANSITION#3a` marker written (`tournaments.ts:471,719`) | None |
| Ledger slots | Not written. `MatchState` carries `plannedStartAt`, `plannedCourtId`, `scheduleStatus` (`transform/brackets.ts:201`) | Add |
| Result revision 1 | Not written. The API reads a final match with no revision as revision 1 and backfills on first correction | Add |
| `usedStages` on the scope header | Not written | Add |
| `TRANSITION#2a` marker | Not written, so the page-load floor repair runs once per migrated tournament | Decide (section 3) |
| Reverse delta | Reads `CheckIn` items (`reverse-delta.ts:67,98`), which no longer exist | Fix |
| Parity | Registration-keyed standings, counts, matches (`README.md`, "Parity") | Add person, ledger and revision checks |

## 3. Design decisions (made here, do not reopen)

1. **Reuse the API's item builders.** Revision 1 comes from `backfillRevision` in `services/api/src/matches/results.ts`. Ledger items come from the encoder in `services/api/src/schedule/ledger-store.ts`. The transform never hand-writes these shapes.
2. **R3 is closed in the transform.** Every roster row without a global player gets a new, unclaimed global player, so a person id is unique across competitions. Rows in one organization with the same normalized email **and** the same normalized name share one. Same email with different names stay separate people and are listed in the report as `possible_duplicate` (siblings on a parent's email stay two people). Never merge on name alone.
3. **Revision 1 for every final, non-bye match**, `source: 'backfill'`, with `sides` (registration and person ids), the scoring rules resolved from the migrated tournament and category, and `MatchState.resultRevision = 1`. A legacy match marked corrected still gets only revision 1; old correction history stays in the legacy audit and is not rebuilt.
4. **Ledger from legacy plan fields.** Each match with a planned start and court becomes a slot in `VENUE#<t> / LEDGER#<day>` with owner `t:<tournamentId>`, people resolved through its registrations, and the published and locked flags it had. No windows are created, so the courts stay unmanaged, as today. `MatchState.planVer` is set to match, so `reconcilePlanCopies` finds nothing to do.
5. **History is not judged, the future is.** For a venue-day before the snapshot date, slots are written as they were, and rule breaks (person overlap, court overlap, rest) are counted in the report only. For a venue-day on or after the snapshot date, the domain validator runs and a break is a **blocking** finding (exit code 2), because the calendar would refuse the next edit.
   - Rulings 2026-12-01 (PR 382). **Past day, no slot written:** keep the match's plan copy and published time exactly as migrated. It is history the public page showed, the match is over, and nothing will plan on that day again. Count these as `pastUnslotted` in the Calendar section; the slot validator skips past days. **Future day, time but no court (`COURT_UNSET`):** not blocking. The old scheduler planned times without courts, so this is the normal legacy shape. The match lands unplanned (plan fields and published time cleared, no slot) and is listed by match id under future breaks with code `COURT_UNSET`. The acceptance report shows the count as "matches to re-plan on the planner". Every other future break stays blocking.
6. **`usedStages`:** a category with a pool stage and an elimination stage gets `{<poolStageId>: ['elim-<stageId>']}`; with level brackets, `['levels-<categoryId>']`.
7. **`TRANSITION#2a`:** written when no match of the tournament is live in the snapshot. Left out when one is, so the existing repair claims the people on first load. Do not copy the repair into the transform.
8. **`personIds` is never written by the transform** (spec 03 section 11).
9. **Rehearsals are scripts, not manual checklists.** One script per rehearsal drives the API and asserts every "Expect" line. The staging browser walkthrough stays, but only for what a script cannot see.
10. **"Migrated data" for a rehearsal** means the rehearsal's setup is seeded in the legacy shape, taken through extract, transform and load, and the steps then run on the migrated tournament. Rehearsal B has no legacy form: its league is created new, at the migrated venue, next to the migrated tournament that holds the first court.
11. **Reverse delta is repaired, not extended.** It reads attendance items where it read check-ins. Items with no legacy counterpart (revisions past 1, ledger, sessions, claims, displays) are counted under `skipped`. Whether a 72 hour rollback is still wanted is a cutover question for RamC, not this slice.
12. **Nothing under `functions/`, `firebase.json` or `firestore.rules` is deleted here.** That waits for RamC's explicit go on closing Firebase.
13. **Reports from real data never enter the repository.** The repo is public. Real-snapshot reports go to the project files folder only, and the acceptance report quotes counts, not names.

## 4. Pull requests

### 7a. Transform, validators, parity

- `services/migrate/src/transform/identity.ts`, `tournaments.ts`: decision 2. Report section "People": created, shared, `possible_duplicate` pairs (ids only).
- `transform/brackets.ts`: decisions 3, 6, 7.
- New `transform/ledger.ts`: decisions 4 and 5. Report section "Calendar": slots per venue-day, past breaks by code, future breaks listed with match ids.
- `src/validate.ts`: report-only validators over the item set: one person on two courts at once; a person holding two bibs; attendance for a person not on the roster; a slot whose match is missing; a final match without revision 1; a revision whose winner differs from its `MatchState`.
- `src/parity.ts` additions, all read back through the API:
  - every roster player resolves to a person, and no person id is shared by two different names unless the report lists it;
  - attendance per person and day equals the legacy check-ins of that person's registrations;
    - Ruling 2026-12-01: through the API this covers the current check-in day only. No route reads a past day and none is added: past attendance gates nothing after migration (results and standings never read it). Past days are covered offline instead: `src/validate.ts` compares every transformed `ATT#<day>#<person>` item with the legacy check-ins of that person's registrations for that day, over the item set, and reports mismatches by id. The acceptance report lists this as "past-day attendance: checked on the item set, not read back".
  - revision 1 of each final match equals the `match_scores` winner and games;
  - `getTournamentVenueDay` slots equal each match's planned court, start and end;
  - the correction dialog's source (`listMatchRevisions`) returns exactly one revision per final match.
- `src/reverse-delta.ts`: decision 11.
- Tests: extend `test/transform.test.ts`, `parity.test.ts`, `migrated-play.test.ts`. `migrated-play` gains: correct a migrated final match (revision 2, no backfill write needed); move a migrated planned match on the calendar; check a person in and call a migrated match.
- Docs: `README.md` ("What the transform does", "Parity"), `RUNBOOK.md` (reverse-delta limits).

### 7b. Rehearsal scripts

- `scripts/testing/rehearsal-a.mjs` and `rehearsal-b.mjs`. Arguments: `--api URL`, token references by env name (never a raw token on the command line), `--seed fresh|migrated`, `--races N` (default 10, 50 for acceptance), `--out DIR`.
- Each script: seeds its setup through the API (fresh) or finds the migrated tournament by slug (migrated); runs the steps in order; asserts every "Expect" and every "Verify, API" line of the proposal; runs each **Race** case N times on freshly seeded copies with requests built first and released together; writes `result.json` and `result.md` (step, expectation, observed, pass or fail, timings).
- A race case passes when every run ends in an allowed outcome and both orderings were seen at least once (report it when only one was seen; that is a warning, not a failure).
- The "Persistence" checks use a read-only admin route or the consistency check already in `services/api/src/matches/consistency.ts`. Do not give the script table access.
- `services/migrate/cli/seed-legacy.ts`: add the Rehearsal A setup in the legacy shape (the pool of three pairs, the four-player knockout, the courts, the planned times).
- Ruling 2026-12-01: no CI rehearsal job (it would be a new heavy job). The scripts run on demand against the local API and in 7d. They replace no existing test. Each `result.json` carries the commit it ran on.
- `scripts/testing/acceptance-report.mjs` builds the §7 report from the four rehearsal results, the migrate report and a manual-values file. It refuses mixed commits. Its header status reads "incomplete" while any required value is missing or any rehearsal fails. The transform report gains `sections.calendar` with `breaks {past, future}` (7a calendar part, unblocked once 3b-3 merged).
- Reuse `scripts/testing/live-latency.mjs` and `calendar-checkpoint.mjs` helpers for sign-in and timing.
- Rulings from the first Rehearsal B run (2026-12-01):
  - **Holder name on a refusal.** A tournament refused by a league window must see the league's name. `holderNamer` in `services/api/src/schedule/venue-day.ts` names a window by its stored holder only when that holder is a league of the tournament's own org (published or not: the org booked and named that window itself). Everything else keeps the spec 03 rule: a publicly visible tournament of the same org by token, else "In use". A sibling draft tournament's window, an outside group and another org's holder stay "In use".
  - **Transition venues are not shared.** The org window routes refusing a tournament's own transition venue is intended. On migrated data the script first moves the migrated tournament to an org venue with `setTournamentVenue`, then books league windows.
  - **Phone steps.** Checked through the player routes with player tokens (auto-linked by verified email), not through app screens; the look is checked in the 7d walkthrough. `MyCheckInEntry` gains optional `partnerPresent` (derived on read from the partner's attendance; omitted without a partner). Call notifications are asserted as deduped per spec 02 (one `match_ready` per match per 2 minutes, none for a withdrawal).
  - **Races.** Allowed loser outcomes for two racing bookings: `409 COURT_WINDOW_CONFLICT`, or `409 STALE_WRITE` followed on one retry by `COURT_WINDOW_CONFLICT` (or success when the two do not overlap). Report how often each was seen.

### 7c. Delete what nothing uses

Confirm each by grep before deleting; a file with a remaining caller stays and is listed in the PR.

- Domain: `packages/domain/src/checkin/presence.ts` (`computeCheckIn`) and `packages/domain/src/matches/assignmentGate.ts` if still present, once the registration check-in handlers no longer import them.
- API: the `Correction` key helpers (`keys.correction`, `correctionPrefix`) and any reader of `CORR#`; `POOL_LOCKED`; whatever is left of `matches/scheduling.ts` and `schedule.ts` after spec 03 3b-3; the `cascade` field.
- Registration-level check-in routes (`checkInRegistration`, `undoCheckIn`, `markNoShow`, `undoNoShow`, `selfCheckIn`): keep the routes that the SPA, the mobile app or the partner surface still call; delete the rest from the contract with a note under breaking changes. List the callers in the PR.
- SPA: Match Control's old schedule mode, the old correction dialog code paths, client-side person and rest checks.
- `announceMatch` stays until its sunset date. The lazy transitions `2a` and `3a` stay until after cutover.
- `packages/domain/README.md`: update the table of copies. The `functions/` copies stay (decision 12).

### 7d. Dry run and acceptance (verifier, with RamC's inputs)

Needs the owner inputs listed in `RUNBOOK.md` ("Inputs the owner provides"). It runs where those credentials already live. Steps:

1. Extract the real snapshot. Transform. Read the report: zero blocking findings, or each one explained.
2. Load into the staging table (the load never overwrites). Run parity with `--check-public`.
3. Reconcile three tournaments by hand against the Firebase site: one pool plus knockout, one with level brackets, one double elimination. Compare the bracket, every result, the standings table and the schedule. Record the three names in the private report only.
4. Deploy one commit to staging. Run `rehearsal-a` and `rehearsal-b` with `--seed fresh --races 50`, then with `--seed migrated --races 50`.
5. Do the browser walkthrough of both rehearsals once on migrated data: the staff screens, the public page, the phones.
6. Write the acceptance report (section 7).

## 5. Tests

Covered inside each PR above. Add one cross-check: `npm run test:integration` runs `migrated-play` after the transform fixtures change, so a new item shape that the API cannot read fails in CI.

## 6. Staging gate (slice exit)

Section 4, 7d, steps 2 to 5 are the gate. A failing rehearsal step is fixed and the whole of 7d step 4 runs again at the new commit. Results from two different commits are not combined.

## 7. Acceptance report

One document in the project files folder, `courtmastr-ga/acceptance/acceptance-<commit>.md`:

- the commit, the date, the staging table, who ran it;
- transform report totals: mapped, merged, rejected by reason, warnings, `possible_duplicate` count, past and future calendar breaks;
- parity result per check, with counts;
- the three hand reconciliations: pass or the differences found;
- Rehearsal A and B, fresh and migrated: a table of every step and race case with pass or fail, and the measured times against the gates (live scores p95 under 2 s and none over 5 s; calendar staff delay; public page within 5 s);
- idle cost check: staging at zero when idle;
- open gaps, each with an owner;
- the reminder list for go-live (reset the admin and organizer passwords).

Only when this report is clean does the planner propose cutover to RamC.

## 8. Risks

- **Real data breaks a rule on a future day.** Decision 5 blocks. The fix is made in the legacy site before the final snapshot, or the slot is dropped with a report line; RamC chooses per case.
- **Person merge mistakes.** Decision 2 never merges on name alone and reports every near miss. A wrong split is fixable later by the merge tool; a wrong merge is not.
- **Staging holds real personal data after 7d step 2.** Access to staging stays as it is today. Delete the loaded tournaments from staging after acceptance if RamC asks.
- **Rehearsal scripts drift from the proposal.** Each assertion carries the step number from the proposal, so a reviewer can tick them off.
- **Deletion removes a route a partner uses.** No partner is live; the PR still lists every removed operation under breaking changes.

## 9. Out of scope

Cutover, DNS, the production table, the Cognito import, closing Firebase, deleting `functions/`. Theme pass. Billing. Unattended league operation.

## 10. Issue 322: Google users split from their native account (design, 2026-12-01)

**Problem.** The Pre Sign-up trigger links a Google identity only on its first sign-in. A Google user created before that fix stays a second account: other sub, no `custom:uid`, same verified email as the native user. Add-member by email then answers `EMAIL_AMBIGUOUS`, and pending invites could be claimed by either account.

**Deliverable.** One command in `services/migrate/cli/cognito-command.ts`: `cognito split-check`. Read-only by default; `--apply` repairs. No API route, no contract change, no trigger change.

**Find.** Page the user pool. A split is a federated user (username `google_<id>`) whose verified email equals the verified email of exactly one enabled native user that has no Google identity linked. Two or more native matches: report as `ambiguous`, never touch.

**Classify each split by what the federated account owns in the table** (look up `COGNITO#<sub>` and the user it points to):

- `empty`: no user record, or a profile with no org or tournament membership, no player link, no registration, no review. Safe to repair.
- `has_data`: anything else. Report only. A person decides; no automatic merge of app data in this slice.

**Repair (`--apply`, `empty` only), in this order.** Delete the federated account's app rows (profile and `COGNITO#` pointer) in one transaction; delete the federated Cognito user; link the Google identity to the native user with `linkProvider`. Cognito links only an identity that does not exist as a user yet, which is why the delete comes first; confirm that in the current Cognito documentation before coding. If the link fails after the delete, the next Google sign-in goes through Pre Sign-up and links itself, so the order is safe to retry. Re-running the command is a no-op for repaired users.

**Report.** `split-report.json`: counts and, per split, both subs, the class and the action taken. Ids only, never an email or a name. Written to the `--out` directory, never into the repository.

**Rules.** Credentials by environment name only. `--apply` refuses to run unless `--env staging` or an explicit `--confirm-env <name>` matches the pool it reads. The production run is an owner step in the cutover runbook: run the check first, share counts only, apply after RamC's go.

**Tests** (in-memory directory and table fake): no splits; one empty split repaired and linked; a split with a membership is reported and untouched; an ambiguous email is untouched; unverified email on either side is not a split; second run changes nothing; link failure after delete leaves a state the trigger repairs.

**Security review:** required (identity).
