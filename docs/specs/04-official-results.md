# Spec 04: Slice 4, official results

Planner spec for the builder. Base: `master` with slice 3 (spec 03) merged. Nothing here needs the venue ledger, so it can also start from current `master` if slice 3 is blocked.
Read first: `docs/architecture/aws/COMPETITION_CORE.md` ("Shared rules", "Slice 4: official results"), `packages/domain/src/results/revisions.ts` (the rules, already merged in slice 1), and the proposal file sections "Scoring and official results" and Rehearsal A steps 4 and 5.
Facts were read on `master` at 1d189c7 on 2026-12-01.

## 1. Goal

A result is a numbered, never-edited revision. Finalising writes revision 1. A correction writes the next number and names the one it replaces. A reset writes a void. A correction that would disturb later play asks the organizer first, with the exact list, and then resets those matches and frees their courts and people in the same write. A result a later stage was drawn from is refused until the organizer picks "reopen and redraw" or "record it and let the draw stand". The scoring rules a match was played under are stored on the match.

Done when: Rehearsal A steps 4 and 5 pass on staging, and all of Rehearsal A passes at one commit.

## 2. What exists

| Piece | Where | State |
|---|---|---|
| Revision rules | `packages/domain/src/results/revisions.ts`: `appendRevision`, `resultsUsedBy`, `correctionDecision` | Merged, tested (`packages/domain/test/rehearsalA.test.ts`). **No service calls them yet** |
| One finalise path | `completeInScope` in `services/api/src/matches/commands.ts:164`. `completeGame`, `completeMatch`, `recordWalkover` and `replaceMatchScores` (with `complete`) all end there | Keep. Revision 1 goes in here once |
| Correction and reset | `services/api/src/matches/corrections.ts`: `correctMatchScore`, `resetMatch`, `listCorrections` | Replace the decision logic. Keep the brackets-manager mechanics (`downstreamOf`, `resetBracketMatch`, `clearedState`) |
| Today's "started" | `hasStarted`: `in_progress` or final. Called and on-court matches are reset silently | Too narrow. Widen |
| Today's confirm | `cascade: true`, a blind boolean | Replace with the exact list |
| Today's pool lock | `409 POOL_LOCKED`, only when the winner changes and a category elimination stage exists (`corrections.ts:120`). Level brackets, same-winner edits and resets are not covered | Replace with `RESULTS_USED` |
| Level generation | `generateLevels` reads the pool with `BracketSession.load`, no lock (`level-service.ts:62`) | Race. Fix with the used mark |
| Scoring rules | `scoringConfigFor(tournament, category, stageId)` read from settings on every command (`commands.ts:88,186,337,424`, `corrections.ts:115`) | Not pinned. A settings change re-judges old results |
| Correction history | `Correction` items `CORR#<scope>#<m>#<at>#<id>` (`keys.correction`), read by `listMatchCorrections` | Stop writing. Revisions replace them |
| Standings | `services/api/src/matches/standings.ts`, computed on read from `MatchState` (`status`, `winnerId`, `scores`). No stored counters | Keep. See decision 3 |
| Projector ordering | `services/projector/src/projector.ts`: generation counter, an older generation never overwrites, self-heal pass | Already done. Only an acceptance check here |
| Staff client on 412 | `versioned` in `src/stores/scoring.ts:236` and `withMatchVersion` in `src/stores/matchApiSupport.ts:46` refetch once and resubmit | Must stop for finalise and correct |
| Correction dialog | `src/features/scoring/components/ScoreCorrectionDialog.vue`, opened from `ScoringInterfaceView.vue` and `MatchListView.vue` | Rework |

## 3. Design decisions (made here, do not reopen)

1. **Revision item:** `TOURN#t / RESULT#<apiMatchId>#<0000n>` (number zero-padded to 4). Put with `attribute_not_exists(PK)` in the same transaction as the `MatchState` write. Never updated or deleted, except when its bracket is deleted (decision 9).
2. **`MatchState.resultRevision`** is the number of the current revision (official or void). Absent when the match never had one. It is the version of the result chain.
3. **`MatchState` stays the derived copy** of the current official revision (`status`, `winnerId`, `scores`). Standings, brackets and public pages keep reading `MatchState`. They are equal by construction, because both are written in one transaction. `services/api/src/matches/consistency.ts` gains a check that proves it (section 7). This avoids one read per match on every standings request.
4. **The bracket engine stays brackets-manager.** The domain functions decide. The existing mechanics apply the decision.
5. **`If-Match` on correct and reset carries the result revision**, not the match `ver`. Missing header is `428`. A mismatch is `412 STALE_REVISION` with `currentRevision` in the problem body. The client gets the number from `Match.resultRevision`. Finalise keeps `If-Match` on the match `ver` as today.
6. **Matches finalised before this slice have no revision item.** The first correction or reset of such a match writes revision 1 (from the stored state, `source: 'backfill'`) and the new revision in the same transaction. `Match.resultRevision` reads as 1 for a final, non-bye match with no stored number. Slice 6 migration writes revision 1 for every final match; do not write a backfill job here.
7. **Byes carry no revision.** An automatic bye advance (`bye: true`) is never finalised, corrected or reset.
8. **A reason is needed only to replace an official revision or to void.** Finalising again after a void (a replay) needs none. This is a small change to `appendRevision`: today it asks for a reason whenever a revision exists. Change the domain function and its test first.
9. **Deleting or regenerating a bracket deletes its revision items** with the match items (same bulk flush and journal). A new bracket starts clean.
10. **Scoring rules are pinned at first play, not at placement.** `MatchState.scoringRules` is set by `startMatch`, the first `scorePoint`, `replaceMatchScores` and `completeInScope`, whichever comes first, when absent. The design doc says "or when it goes on court"; the floor commands have no scoring context and a settings change before the first point is harmless, so placement does not pin. A reset clears the pin. Each official revision stores the rules it was judged by.
11. **"Used" mark on the scope header.** The category scope header gets `usedStages: { <stageId>: [drawId, ...] }`. Draw ids: `elim:<stageId>` for a category elimination stage, `levels:<categoryId>` for level brackets. Set by `generateEliminationFromPool` and by the first `generateLevelBracket` of a category. Cleared by `deleteEliminationStage` and by the last `deleteLevelBracket`. `generateLevels` (the assignment) does not set it, but it must now refuse when the header version moved since it ranked the pool: put a `ConditionCheck ver = :read` on the category scope header in its commit.
12. **"Reopen and redraw" is two steps the server runs in order:** delete the drawn stage or level brackets through the existing delete functions (they refuse when a drawn match has started; map that to `409 LATER_STAGE_STARTED`), then write the correction. If the second step fails, the pool is simply unlocked and the organizer retries; nothing is half applied. The response names `redrawIds`; the organizer generates the next stage again by hand.
13. **`replaceMatchScores` stays.** The design doc lists it for deletion, but it is manual score entry for a match in play (PD-7), not a correction path. It already refuses a final match.
14. **A wrong walkover is fixed by reset, then record again.** A correction takes game scores that decide the match. Both steps leave revisions.
15. **Old `Correction` items are left in place and no longer read.** `listMatchCorrections` is removed. It was staff-only, not partner-exposed.

## 4. Data model

```
TOURN#t / RESULT#<m>#<0000n>        type 'ResultRevision'
  matchId, scope, number, kind ('official' | 'void'), replaces (number | null)
  winnerId?, winnerSide? ('A' = participant1, 'B' = participant2)
  games?            GameScore[] as stored on MatchState
  outcome?          'played' | 'walkover' | 'retired'      walkoverReason?
  sides             { a: { registrationId, personIds }, b: { registrationId, personIds } }
  rules?            the pinned ScoringConfig (official only)
  reason?           required to replace an official revision, and on a void
  choice?           'confirm_reset' | 'reopen_and_redraw' | 'record_and_keep_draw'
  affectedMatchIds? reset, voided or activated by this revision
  source            'finalise' | 'correction' | 'reset' | 'backfill'
  recordedBy, recordedAt
```

`sides.*.personIds` come from `personsOfPlayers` over the registration's players. Slice 5 standings by person read them.

`MatchState` adds `resultRevision?: number` and `scoringRules?: ScoringConfig`. Keep `corrected` and `correctionCount` (the SPA shows the badge).

Scope header adds `usedStages`. Add it to `ScopeHeaderSnapshot` so a bulk-flush recovery puts it back.

New key helpers in `services/api/src/data/keys.ts`: `resultRevision(t, m, n)`, `resultRevisionPrefix(m)`.

## 5. Contract (OpenAPI first)

Edit `api/openapi.yaml`, then `npm run api:lint` and `npm run api:gen`.

| Operation | Route | Change |
|---|---|---|
| `correctMatchResult` (renames `correctMatchScore`) | `POST /tournaments/{t}/matches/{m}/corrections` | Body `ResultCorrectionRequest`. `If-Match` is the result revision. Authz unchanged: `platform:admin, org:admin, tournament:organizer, partner:manage` |
| `resetMatch` | `POST .../matches/{m}/reset` | Body gains `choice`, `confirmedAffected`. For a final match `If-Match` is the result revision; for a match not yet final it stays the match `ver` |
| `listMatchRevisions` (replaces `listMatchCorrections`) | `GET .../matches/{m}/revisions` | `platform:admin, org:admin, tournament:organizer`. Newest first. No paging (a chain is short) |
| `completeMatch`, `completeGame`, `recordWalkover`, `replaceMatchScores` | unchanged routes | Response `match.resultRevision` is set. No request change |

Schemas:

- `ResultCorrectionRequest`: `{ scores: GameScoreInput[1..5], reason: string 3..500, choice?: 'reopen_and_redraw' | 'record_and_keep_draw', confirmedAffected?: Id[] }`. `cascade` is removed.
- `ResultCorrectionResult`: `{ match: Match, revision: ResultRevision, resetMatchIds: Id[], voidMatchIds: Id[], activateMatchIds: Id[], redrawIds: string[] }`.
- `ResultRevision`: `number, kind, replaces, winnerId?, games?, outcome?, reason?, choice?, affectedMatchIds, source, recordedBy, recordedAt`. No `sides` and no `rules` in the API body.
- `MatchResetRequest` adds `choice?` and `confirmedAffected?`.
- `Match` adds `resultRevision: integer | null`. Not on `PublicMatch`.
- Problem bodies (extensions on the existing `Problem` schema, documented on the route):
  - `409 DOWNSTREAM_STARTED`: `choices: ['confirm_reset']`, `affected: AffectedMatch[]`.
  - `409 RESULTS_USED`: `choices: ['reopen_and_redraw', 'record_and_keep_draw']`, `affectedDraws: [{ id, kind: 'elimination' | 'levels', name }]`.
  - `409 LATER_STAGE_STARTED`: `affected: AffectedMatch[]`.
  - `412 STALE_REVISION`: `currentRevision: integer`, `current: ResultRevision`.
- `AffectedMatch`: `{ matchId, label, status, courtName?, score?, bye? }`. `label` is the round name plus the two side names, built server side (`matchParticipantNames`). `status` uses the domain words: `ready, called, on_court, in_progress, completed`.

`POOL_LOCKED` and `MATCH_NOT_DECIDED` handling: `POOL_LOCKED` is removed. `MATCH_NOT_DECIDED` stays.

Before renaming, grep `correctMatchScore`: `src/stores/scoring.ts`, `services/api/test/authz-matrix.test.ts`, `partner-credentials.test.ts`, `floor-release-paths.test.ts`, `docs/features/SCORE_CORRECTION.md`, and the generated route files.

## 6. Two pull requests

### 4a. Server

New file `services/api/src/matches/results.ts`:

- `revisionsOf(table, t, m)`: one Query on the prefix, consistent.
- `revisionWrite(tx, ...)`: builds the item from `appendRevision`'s answer. Maps `ALREADY_FINAL` to `409`, `STALE_REVISION` to `412`, `REASON_REQUIRED` and `WINNER_REQUIRED` to `422`.
- `contestOf(ms)`: `MatchState` to the domain `ContestNode`. Status map: `cancelled` is `not_needed`; `scheduled` with a side missing is `pending`; `scheduled` with both sides is `ready`; `scheduled` with `calledCourtId` is `called`; `ready` with `courtId` is `on_court`; `in_progress`; `completed` or `walkover` is `completed` (a bye too, flagged `bye` in `AffectedMatch`). `feederIds` come from `downstreamOf` links inverted. `neededWhen` marks the double-elimination grand-final reset match (find how `bracket-sync.ts` decides it is needed and reuse that test).
- `drawsOf(header, session)`: the scope's `usedStages` as `DrawNode`s. `matchIds` are the drawn matches: same scope for `elim:`, loaded from the level scopes for `levels:` (status only).
- `pinRules(ms, scoring)`: returns `ms.scoringRules ?? scoringConfigFor(...)`, and the state with the pin set. Every `scoringConfigFor` call in `commands.ts` and `corrections.ts` goes through it.

Changes:

1. `completeInScope`: pin the rules, then `appendRevision` with `expectedCurrent: ms.resultRevision ?? null` and put the revision in `decorate`. Set `resultRevision` on the completed state. `outcome` from the decision (`walkover` or `earlyEnd`).
2. `correctMatchResult` (rewrite of `correctMatchScore`), inside `withScopeRetry`:
   - Load session and `ms`. Refuse a bye or a non-final match as today.
   - Check `If-Match` against `ms.resultRevision ?? 1`. Mismatch: `412 STALE_REVISION`.
   - Validate scores with the **pinned** rules (`ms.scoringRules`, falling back to settings for a legacy match).
   - `used = resultsUsedBy(...)`, then `correctionDecision({ used, winnerChanges, newWinner, contests, choice, confirmedAffected })`.
   - `needs_organizer_choice` and `refused`: throw the problem from section 5. Nothing is written.
   - `allowed`: for `reopen_and_redraw`, run decision 12 first, then reload the session. Then apply with today's mechanics: reset each id in `resetContestIds` leaves first (`resetBracketMatch`, `clearedState`, clear `scoringRules`), collect floor holders, write the corrected result into the bracket, `syncMatchStates`, `releaseHeld`. For `record_and_keep_draw` on a round-robin match use the existing "written on the record itself" branch for both same-winner and changed-winner.
   - Each reset match that was final gets a **void revision** (`source: 'correction'`, reason "Reset by correction of <label>").
   - Every contest in `decision.conditions` that the flush does not rewrite gets `ConditionCheck ver = :read`. The header `ver` covers the draws condition.
   - Audit `match.corrected` with before, after, choice, affected. No `Correction` item.
   - Notifications: people of each reset match get `schedule_change` ("Your match was withdrawn after a result correction"). People newly placed by `syncMatchStates` get `schedule_change` ("You are now in <round>"). Use `usersOfRegistrations` and `notificationItem` as `court-calls.ts` does.
3. `resetMatch`: a final match goes through the same decision with `winnerChanges: true` and no new winner. Any started downstream match needs `confirmedAffected`; today's "reset them first" refusal goes away. A used stage needs a `choice`. Writes a void revision. A match not yet final resets as today and writes no revision.
4. `generateEliminationFromPool`, `generateLevelBracket`, `deleteEliminationStage`, `deleteLevelBracket`, `generateLevels`: decision 11.
5. `bracket-session.ts`: delete revision items with their bracket (decision 9); `usedStages` in the snapshot.
6. `matchToApi`: `resultRevision`.
7. `floor-release-paths.test.ts` lists the files allowed to free courts and claims. The correction still releases only through `releaseHeld`. Keep that test green without widening its list.
8. Docs: rewrite `docs/features/SCORE_CORRECTION.md`; add "Slice 4 as built" to `COMPETITION_CORE.md`; `docs/releases/UNRELEASED.md`.

### 4b. Clients

- `src/stores/scoring.ts`: add `finalising` commands (`completeMatch`, `recordWalkover`, `submitManualScores` with `complete`) and `correctResult`, `resetMatch` that do **not** go through the refetch-and-retry in `versioned`. On `412` they refetch the match, keep the user's input, and return `{ stale: true, current }`. Point scoring keeps today's behaviour.
- `ScoreCorrectionDialog.vue`, three states in one dialog, no nested dialogs:
  1. **Edit.** Scores, reason, "Revision n" label, history list from `listMatchRevisions` (number, who, when, reason).
  2. **Confirm reset** on `DOWNSTREAM_STARTED`. Title "This changes matches that have started". One row per `affected` match: label, status chip, court, score so far. Button "Reset these matches and save". Sends `confirmedAffected`. If the answer is `DOWNSTREAM_STARTED` again, show "The list changed" and the new rows.
  3. **Results used** on `RESULTS_USED`. Two radio choices with one sentence each. "Reopen and redraw: deletes the <draw name> so you can generate it again. Only possible before any of its matches is called." "Record and keep the draw: saves the corrected result. The <draw name> stays as drawn." On `LATER_STAGE_STARTED` the first choice is disabled with the reason.
  - On `412`: banner "Someone else changed this result" with the current revision's scores and reason, and a "Start again from the current result" button. Never resubmit by itself.
  - After `reopen_and_redraw` succeeds: snackbar with a "Generate again" link to the category's bracket page.
- Reset dialog (find it in `MatchListView.vue`): same confirm and choice states. Share them as `CorrectionImpactPanel.vue`.
- `apps/mobile/src/stores/scorer.ts`: on `412` from finalise, show "This match changed. Check the score." and reload. No silent retry. The mobile app has no correction screen; none is added.
- Help text: `src/features/help/helpContent.ts` correction entry.

## 7. Tests

Domain (`packages/domain/test`): the reason rule change of decision 8 (finalise after void needs no reason; replace official without reason refused; void without reason refused).

API integration (`services/api/test/results.test.ts`, new; in-process fake):

- Finalise writes `RESULT#m#0001`; a retried finalise with the same key returns the stored response and writes nothing; with a new key it is refused and there is still one revision.
- Rehearsal A step 4, items 2 to 7, as written in the proposal. Include: same key returns the same response and no third revision; new key naming revision 1 gives `412 STALE_REVISION` with `currentRevision: 2`; same-winner correction needs no confirmation and leaves the final untouched; a scorekeeper gets `403`.
- Widened "started": the final is only **called**, then only **on court**. Both ask for confirmation. After confirm the court is free, the on-deck call is gone, the claims are released (`ORG#o / CLAIM#p` has no `matchId`).
- Changed list: answer `DOWNSTREAM_STARTED`, start another downstream match, confirm with the old list. Refused with the new list.
- Reset of a final match with a started downstream match: confirm path, void revision written, replay gives revision 3 with no reason asked.
- Rehearsal A step 5, the four `RESULTS_USED` cases: same-winner change in a used pool; reset of a used pool match; pool correction after level brackets exist; "record, draw stands" with a knockout match already played leaves the draw byte-equal.
- `reopen_and_redraw`: allowed before any drawn match is called, elimination stage gone, `usedStages` empty, revision written. With one drawn match called: `409 LATER_STAGE_STARTED`, nothing changed.
- Legacy match with no revision item: correction writes revisions 1 (`backfill`) and 2 together.
- Pinned rules: play a match under 21 points, change the category to 15, correct the score to 21-19. Accepted. A new match in the same category is judged by 15.
- Bracket delete removes the revision items. Regenerate, finalise: revision 1 again.
- Existing format cases still pass: bye advancement, pool to knockout, level brackets, double-elimination grand-final reset (`brackets.test.ts`, `standings-pool-elimination.test.ts`, `levels-commit.test.ts`).
- Consistency check: for every final non-bye match, `MatchState` winner and scores equal the current official revision; a match whose current revision is a void is not final.

Races (`services/api/test/result-races.test.ts`, same harness as `floor-races.test.ts`, 10 runs per PR):

- "Assign the final to C1" with "correct SF1". Allowed: revision 2 and the assign refused, or the assign wins and the correction answers `DOWNSTREAM_STARTED` with nothing written.
- Confirmed correction with a point on the final. Allowed: point discarded with the reset, or refused after it.
- `generateLevels` with a pool correction. Allowed: levels built from the corrected table, or the generate refused. Never levels from the old table with the new result recorded and no mark.
- Two corrections naming revision 1. Exactly one wins; the other gets `412`.

SPA unit (`tests/unit`): the dialog's three states from mocked problems; no resubmit on `412`; `confirmedAffected` echoes the list exactly.

Authz: `npm run test:authz` after the rename. `listMatchRevisions` refuses scorekeeper, check-in and volunteer sessions.

## 8. Staging gate (slice exit)

On a fresh staging tournament seeded as Rehearsal A (pool of three pairs plus a four-player knockout):

1. Play SF1 and SF2. Put the final on court and score one point.
2. Correct SF1 to the other winner. The dialog lists the final with court and score. Nothing changed yet (reload the bracket to prove it).
3. Confirm. SF1 shows revision 2 with the reason and revision 1 kept. The final shows the new pairing, no score. The court is free on Match Control.
4. In a second organizer window that still shows revision 1, submit a correction. It shows "Someone else changed this result" and does not save.
5. Correct pool match D3 to the other winner. The pool table changes in the app and on the public page. Time it: under 5 seconds on the saved-pages path, and note the figure.
6. Generate the elimination stage from the pool, then correct a pool score. The dialog offers the two choices. Try both on two copies.
7. A scorekeeper account sees no correction button, and the API call answers 403.
8. Phones: the newly placed player sees the final; the removed player sees it withdrawn.
9. Run the full Rehearsal A (steps 1 to 5) at this one commit and record the commit, results and gaps.

If any step fails, fix or roll back before slice 5 starts.

## 9. Risks

- **Transaction size.** A confirmed correction in a 64-draw bracket can rewrite many items. `BracketSession.commit` already switches to bulk mode with a journal over 100 items. Revision puts and the audit ride in the finalize transaction; keep them under its item budget (the corrected match's revision plus one void per reset match; cap at 20 voids, else `409 CORRECTION_TOO_LARGE` asking to reset the later round first).
- **Two-step reopen.** Decision 12 can stop between the delete and the correction. The state is valid and the retry is plain. The UI must say "The draw was removed but the correction was not saved. Save again."
- **Level scopes.** `drawsOf` reads level scopes without their lock. A level match called between the read and the delete is caught by the delete's own refusal, not by the decision.
- **Partner rename.** `correctMatchScore` is in the partner surface. No partner is live. Note the rename in `docs/releases/UNRELEASED.md` under breaking changes.
- **Legacy data.** Matches without `personIds` or a global player give `sides.*.personIds` from the roster id. That is the known open item R3; do not fix it here.

## 10. Out of scope

League fixture results and session close (slice 5, which reuses `results.ts`). Self-reported scores awaiting approval. A point event log. Correcting a walkover in place. Migration backfill of revision 1 (slice 6). Billing.
