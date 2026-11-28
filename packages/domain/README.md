# @courtmastr/domain

Pure CourtMastr business rules, extracted from the SPA under ADR-001 epic E4
(`docs/architecture/aws/ADR-001-aws-serverless-migration.md`, section 4.3).

- No Firebase, Vue, Pinia, brackets-manager or AWS imports. No I/O.
  `test/purity.test.ts` enforces this.
- Runs in the browser, in Vitest, and (from E6) in Lambda.
- Functions that used to log take an optional `DomainLogger` as their last
  parameter. The default is a no-op. The SPA passes `@/utils/logger`, so logs
  are unchanged.
- The SPA consumes it as the npm workspace dependency `@courtmastr/domain`.
  `exports` points at `src/index.ts`, so Vite, Vitest and vue-tsc read the
  TypeScript source directly. There is no build step.

## Layout

| Folder | Contents |
|---|---|
| `src/scoring/` | `ScoringConfig`, `BADMINTON_CONFIG`, `SCORING_PRESETS`, `GameScore`, `MatchStatus`. Game validation (win-by, cap, rally scoring), effective config resolution (tournament, category, elimination stage), winner determination. |
| `src/matches/` | Court-assignment gate (`evaluateAssignmentBlockers`). |
| `src/brackets/` | Deterministic seeding arrays, pool group count, brackets-manager status mapping, winner resolution through `participant.name`. |
| `src/standings/` | Leaderboard types, ranking presets, effective ranking config, pool standings, leaderboard aggregation and BWF 16.2 tie-breakers. |
| `src/pools/` | Pool assignment (serpentine, seeded RNG), pool leveling (summaries, ranking, recommended mode, band and position assignment), pool-to-elimination cut (`nearestBracketSize` and related). |
| `src/scheduling/` | Scheduling rules and constants, time-first scheduler (`computeEpochs`, `scheduleTimes`). |
| `src/checkin/` | Check-in day key (timezone parameter, default `America/Chicago`), daily reset window and targets, presence computation. |

## What moved (old -> new)

| Symbol(s) | From | To |
|---|---|---|
| `sanitizeScoringConfig`, `resolveScoringConfig`, `resolveMatchScoringConfig`, `getGamesNeeded`, `validateCompletedGameScore`, `getScoreInputMax`, `CategoryScoringSource`, `TournamentScoringSource` | `src/features/scoring/utils/validation.ts` (file moved) | `src/scoring/validation.ts` |
| `ScoringConfig`, `BadmintonMatchConfig`, `BADMINTON_CONFIG`, `SCORING_PRESETS`, `GameScore`, `MatchStatus` | `src/types/index.ts` (re-exported there) | `src/scoring/types.ts` |
| `countWins`, `determineWinner`, `getPendingGameCompletion` | `src/stores/matches.ts` (module-private) | `src/scoring/matchResult.ts` |
| `evaluateAssignmentBlockers`, `AssignmentGateInput`, `AssignmentGateOptions` | `src/stores/matches.ts` | `src/matches/assignmentGate.ts` |
| `createSeedingArray`, `createSequentialSeeding`, `createSeedingFromParticipantIds`, `createSeedingArrayWithExistingOrder`, `calculatePoolGroupCount`, `convertBracketsStatus`, `resolveWinnerRegistrationId`, `toNumberId` | `src/composables/useBracketGenerator.ts` (module-private) | `src/brackets/seeding.ts` |
| Leaderboard types (`LeaderboardEntry`, `ResolvedMatch`, `TiebreakerResolution` and the rest) | `src/types/leaderboard.ts` (now a re-export) | `src/standings/types.ts` |
| `RankingPresetId`, `RankingProgressionMode` | `src/types/index.ts` (re-exported there) | `src/standings/types.ts` |
| `RANKING_PRESETS`, `DEFAULT_RANKING_PRESET`, `DEFAULT_RANKING_PROGRESSION`, `resolveRankingPreset`, `RankingPresetDefinition` | `src/features/leaderboard/rankingPresets.ts` (file moved) | `src/standings/rankingPresets.ts` |
| `resolveEffectiveRankingConfig`, `EffectiveRankingConfig` | `src/features/leaderboard/effectiveRankingConfig.ts` (file moved) | `src/standings/effectiveRankingConfig.ts` |
| `buildPoolStandingsEntries`, `comparePoolStandingsEntries`, `sortRegistrationsForPoolStandings`, `toPoolStandingsParticipants` and types | `src/utils/poolStandings.ts` (file moved) | `src/standings/poolStandings.ts` |
| `matchesToResolvedMatches`, `selectMatchesForPhaseScope`, `resolveMatches`, `aggregateStats`, `resolveParticipantName`, `applyEliminationStatus`, `sortWithBWFTiebreaker`, `resolveTieGroup`, `resolvePartialTies`, `findHeadToHeadMatch`, `groupByDescending`, `buildCategorySummaries`, `buildResolvedValues` | `src/composables/useLeaderboard.ts` | `src/standings/leaderboard.ts` |
| `LevelingMode`, `LevelEliminationFormat`, `QualifierCutMode` | `src/types/index.ts` (re-exported there) | `src/pools/types.ts` |
| Pool assignment types | `src/types/poolAssignment.ts` (file moved; still re-exported from `src/types/index.ts`) | `src/pools/poolAssignmentTypes.ts` |
| `SeededRng`, `computePoolPlan`, `assignClassicSerpentine`, `assignShuffledSerpentineModelA`, `validatePoolAssignment` | `src/utils/poolAssignment.ts` (file moved) | `src/pools/poolAssignment.ts` |
| `DEFAULT_LEVEL_NAMES`, `getDefaultLevelNames`, `getSuggestedGlobalBands`, `buildPoolSummaries`, `isCompletedPoolMatch`, `buildResolvedPoolMatches`, `rankPools`, `recommendMode`, `buildDefaultPoolMappings`, `assignByPoolPosition`, `assignByGlobalBands`, the leveling participant name resolver (now `resolvePoolParticipantName`), `PoolSummary`, `PoolMapping`, `PoolLevelParticipant`, `PoolLevelPreview`, `PoolAssignmentResult` (now `LevelAssignmentResult`) | `src/composables/usePoolLeveling.ts` | `src/pools/leveling.ts` |
| `suggestBracketFormat`, `quickPickSizes`, `nearestBracketSize`, `sortByGlobalTopN`, `sortByPoolFirstGlobal`, `sortByTopNPerPool`, `computeEliminationPreview` | `src/composables/usePoolElimination.ts` (file moved) | `src/pools/elimination.ts` |
| `SCHEDULE_DEFAULTS`, `SCHEDULE_CONSTRAINTS`, `SCHEDULE_FIELDS`, `SCHEDULE_STATUS`, `SCHEDULE_RULES`, `ScheduleStatus` | `src/scheduling/scheduleRules.ts` (file moved; still re-exported from `src/scheduling/index.ts`) | `src/scheduling/rules.ts` |
| `computeEpochs`, `scheduleTimes`, `SchedulableMatch`, `TimeScheduleConfig`, `PlannedMatch`, `TimeScheduleResult` | `src/composables/useTimeScheduler.ts` | `src/scheduling/timeScheduler.ts` |
| `UnscheduledMatch` | `src/composables/useMatchScheduler.ts` | `src/scheduling/timeScheduler.ts` |
| `formatCheckInDateKey`, which gains an optional `timeZone` parameter (default `DEFAULT_CHECKIN_TIMEZONE` = `America/Chicago`) | `src/features/checkin/utils/checkInDateKey.ts` (deleted) | `src/checkin/dayKey.ts` |
| `formatDateKey`, `getTodayKey`, `getTodayWindowUTC`, `computeResetTargets`, `MatchForReset` (copy) | `functions/src/dailyCheckIn.ts` | `src/checkin/dayKey.ts` |
| `computeCheckIn`, `CheckInResult` (copy) | `functions/src/checkInHelpers.ts` | `src/checkin/presence.ts` |

## Known gaps

1. **`functions/` keeps its own copies.** `functions/` is a separate CommonJS
   package. Firebase deploys only that folder and installs only its own
   `package.json`. Importing `@courtmastr/domain` from there would change
   `rootDir`, so the `lib/` output layout would change, and the deploy would
   fail to resolve the package. These files are duplicated on purpose until
   the Lambda services replace them (E6, E8, E11):
   - `functions/src/checkInHelpers.ts`, copied to `src/checkin/presence.ts`
   - `functions/src/dailyCheckIn.ts`, copied to `src/checkin/dayKey.ts`
   - `functions/src/bracketHelpers.ts`, which holds its own seeding and
     status helpers (compare `src/brackets/seeding.ts`)
   - `functions/src/scheduling.ts`, which holds a separate legacy
     court-slot algorithm (not the time-first scheduler)

   Changes to these rules must be made in both places until the cutover.
   `tests/unit/checkInHelpers.test.ts` and `tests/unit/dailyCheckIn.test.ts`
   still test the functions copies.
2. **Timezone is still a single default.** The SPA calls `formatCheckInDateKey`
   without a timezone, so behavior is unchanged. Per-tournament timezones
   (decision O17) need a `timezone` field on the tournament, which comes in E5.
3. **Logic that is still in the SPA.** Random seeding shuffles
   (`sortRegistrationsBySeed`, `orderRegistrationsForPool`) stay in
   `useBracketGenerator.ts` because they use `Math.random`. So does the court
   assignment loop in `useMatchScheduler`, which is tied to Firestore reads.
   Both move with the E6 bracket and scheduling services.
