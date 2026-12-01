# Score Correction

## Basic Rules / Business Logic
- Score correction is allowed only for authorized roles.
- Corrections preserve history and must reconcile winner-dependent side effects.
- Correction flows must remain idempotent across repeated edit cycles.
- The winner follows the corrected scores; there is no separate winner override. A correction whose scores equal the current result is refused (422 NO_CHANGE) and writes no revision.
- The audit reason is the quick-reason chip and the typed note joined as `Chip: note`; either alone is enough.

## Workflow (ASCII)
`[Open Correction Dialog] -> [Apply Corrected Scores] -> [Recompute Winner/State] -> [Persist History]`

## Test Coverage
- Direct: `tests/unit/matches.correction.store.test.ts`, `tests/integration/scoring-correction.integration.test.ts`
- Indirect: `tests/unit/scoring.test.ts`, `e2e/p0-score-correction.spec.ts`

## Source References
- `src/stores/matches.ts`
- `src/features/scoring/views/ScoringInterfaceView.vue`
