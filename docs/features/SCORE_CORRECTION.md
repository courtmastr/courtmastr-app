# Result corrections (official results)

Status: built in competition core slice 4 (spec `courtmastr-ga/specs/04-official-results.md`), server first (PR 4a).
The correction dialog rework is PR 4b.

## Model

- Every final result is a numbered **result revision**: `TOURN#t / RESULT#<matchId>#<0000n>`, put once with
  `attribute_not_exists` in the same transaction as the match, never updated or deleted (a deleted bracket takes its
  revisions with it).
- Finalising (complete, walkover, retirement, score entry with `complete`) writes revision 1. A correction writes n + 1
  and names the one it replaces. A reset writes a **void** revision. Playing the match again after a void writes the
  next official revision; it needs no reason.
- `MatchState` stays the derived copy of the current official revision and carries its number as `resultRevision`
  (`Match.resultRevision` in the API). The consistency check reports `RESULT_REVISION_DRIFT` when the two differ.
- A match finalised before slice 4 has no revision item. It reads as revision 1, and its first correction or reset
  writes revision 1 (`source: backfill`) together with the new one.
- Scoring rules are pinned on the match at first play (start, first point, score entry or finalise) and each official
  revision stores them. A correction is judged by the pinned rules, so a later settings change does not make an old
  result invalid. A reset clears the pin.

## Commands

| Route | operationId | If-Match | Notes |
|---|---|---|---|
| `POST /tournaments/{t}/matches/{m}/corrections` | `correctMatchResult` | current result revision | `{scores, reason, choice?, confirmedAffected?}`; organizer, org admin, platform admin, partner manage |
| `POST /tournaments/{t}/matches/{m}/reset` | `resetMatch` | result revision for a final match, match version otherwise | adds `choice?`, `confirmedAffected?` |
| `GET /tournaments/{t}/matches/{m}/revisions` | `listMatchRevisions` | none | organizer only, newest first |

## What a correction may change

The domain functions `resultsUsedBy` and `correctionDecision` (packages/domain `results/revisions.ts`) decide; the
server applies the decision with the brackets-manager mechanics.

- **Same winner:** only the game counts change. Nothing downstream moves.
- **Winner changes:** every downstream match that holds the old winner is reset. When one of them has started
  (called, on court, playing or played) the answer is `409 DOWNSTREAM_STARTED` with `affected` rows; the organizer
  sends the same list back as `confirmedAffected`. A changed list asks again. A reset match that was final gets a void
  revision; its people get a "match withdrawn" notification, and people newly placed get a "new match" one.
- **A later draw was made from the result** (pool to elimination, levels): `409 RESULTS_USED` with two choices.
  `reopen_and_redraw` deletes the drawn stage or level brackets first (refused with `409 LATER_STAGE_STARTED` once one
  of their matches is called or played), then saves the correction; the organizer generates the draw again.
  `record_and_keep_draw` saves the correction and leaves the draw as drawn.
- A stale `If-Match` is `412 STALE_REVISION` with `currentRevision` and `current`; the client never resubmits by itself.
- A wrong walkover is fixed by reset, then recording the result again.

The scope header's `usedStages` mark (pool stage id to `elim-<stageId>` / `levels-<categoryId>`) is set by generating
the elimination stage or the first level bracket and cleared by deleting them. `generateLevels` is refused
(`409 POOL_CHANGED`) when a pool correction landed after it ranked the pool.

Old `Correction` items (`CORR#…`) are left in place and no longer read.
