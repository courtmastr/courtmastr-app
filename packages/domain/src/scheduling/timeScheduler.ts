/**
 * The unscheduled-match shape the SPA schedule views read (src/scheduling/types.ts).
 * The time-first scheduler (scheduleTimes, computeEpochs) that lived here was removed in spec 07 7c part 2: scheduling
 * runs on the venue-day ledger (validatePlacement, the ported planner, computeFeeders in services/api/src/schedule).
 */

export interface UnscheduledMatch {
  matchId: string;
  reason?: string;
  details?: Record<string, unknown>;
}
