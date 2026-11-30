// What-if recommendations: draft matches that could move into idle court time. Ported unchanged in behaviour from
// courtmastr-platform apps/api/src/modules/scheduling/scheduling-recommendations.ts.
import { findSchedulePlacementViolation, type ExistingSchedulePlacement } from './placement';

export type ScheduleRecommendationType =
  | 'move_category_earlier'
  | 'pull_matches_forward'
  | 'borrow_idle_courts';

export interface ScheduleRecommendation {
  id: string;
  type: ScheduleRecommendationType;
  message: string;
  affectedCategoryIds: string[];
  affectedMatchIds: string[];
  fromStartAt: string | null;
  toStartAt: string | null;
  courtsUsed: string[];
  courtIdleMinutesSaved: number;
  projectedEndTimeImprovementMinutes: number;
  confidence: 'high' | 'medium' | 'low';
  blockers: string[];
}

export interface RecommendationAssignment {
  matchId: string;
  categoryId: string;
  courtId: string;
  participantIds: string[];
  plannedStartAt: Date;
  plannedEndAt: Date;
}

export interface RecommendationInput {
  startAt: Date;
  courtIds: string[];
  matchDurationMinutes: number;
  playerBreakMinutes: number;
  minCourtIdleMinutesToReport: number;
  assignments: RecommendationAssignment[];
  candidates: RecommendationAssignment[];
}

interface IdleWindow {
  courtId: string;
  startAt: Date;
  endAt: Date;
}

export function buildScheduleRecommendations(input: RecommendationInput): ScheduleRecommendation[] {
  const recommendations: ScheduleRecommendation[] = [];
  const candidates = [...input.candidates].sort(
    (a, b) =>
      a.plannedStartAt.getTime() - b.plannedStartAt.getTime() ||
      a.categoryId.localeCompare(b.categoryId) ||
      a.matchId.localeCompare(b.matchId),
  );

  for (const candidate of candidates) {
    const durationMinutes = Math.max(
      1,
      Math.round((candidate.plannedEndAt.getTime() - candidate.plannedStartAt.getTime()) / 60000) ||
        input.matchDurationMinutes,
    );
    const windows = idleWindowsBefore(input, candidate.plannedStartAt).filter(
      (window) =>
        minutesBetween(window.startAt, window.endAt) >=
        Math.max(durationMinutes, input.minCourtIdleMinutesToReport),
    );

    for (const window of windows) {
      const candidateEndAt = new Date(window.startAt.getTime() + durationMinutes * 60_000);
      if (candidateEndAt > window.endAt) continue;
      const placements = placementRows(input.assignments, input.candidates, candidate.matchId);
      const violation = findSchedulePlacementViolation({
        candidate: {
          matchId: candidate.matchId,
          courtId: window.courtId,
          participantIds: candidate.participantIds,
          plannedStartAt: window.startAt,
          plannedEndAt: candidateEndAt,
        },
        assignments: placements,
        playerBreakMinutes: input.playerBreakMinutes,
      });
      if (violation) continue;

      const improvement = minutesBetween(window.startAt, candidate.plannedStartAt);
      recommendations.push({
        id: `move-${candidate.matchId}-earlier`,
        type: 'move_category_earlier',
        message: `Move ${candidate.categoryId} earlier to use idle court time.`,
        affectedCategoryIds: [candidate.categoryId],
        affectedMatchIds: [candidate.matchId],
        fromStartAt: candidate.plannedStartAt.toISOString(),
        toStartAt: window.startAt.toISOString(),
        courtsUsed: [window.courtId],
        courtIdleMinutesSaved: durationMinutes,
        projectedEndTimeImprovementMinutes: improvement,
        confidence: improvement >= 60 ? 'high' : 'medium',
        blockers: [],
      });
      break;
    }
  }

  return recommendations.sort(
    (a, b) =>
      b.courtIdleMinutesSaved - a.courtIdleMinutesSaved ||
      b.projectedEndTimeImprovementMinutes - a.projectedEndTimeImprovementMinutes ||
      a.id.localeCompare(b.id),
  );
}

function idleWindowsBefore(input: RecommendationInput, latestStartAt: Date): IdleWindow[] {
  const windows: IdleWindow[] = [];
  for (const courtId of input.courtIds) {
    let cursor = new Date(input.startAt);
    const courtAssignments = [...input.assignments, ...input.candidates]
      .filter((assignment) => assignment.courtId === courtId)
      .sort(
        (a, b) =>
          a.plannedStartAt.getTime() - b.plannedStartAt.getTime() ||
          a.matchId.localeCompare(b.matchId),
      );

    for (const assignment of courtAssignments) {
      const windowEnd =
        assignment.plannedStartAt < latestStartAt ? assignment.plannedStartAt : latestStartAt;
      if (windowEnd > cursor) {
        windows.push({ courtId, startAt: new Date(cursor), endAt: new Date(windowEnd) });
      }
      if (assignment.plannedEndAt > cursor) {
        cursor = new Date(assignment.plannedEndAt);
      }
      if (cursor >= latestStartAt) break;
    }

    if (latestStartAt > cursor) {
      windows.push({ courtId, startAt: new Date(cursor), endAt: new Date(latestStartAt) });
    }
  }

  return windows.sort(
    (a, b) =>
      a.startAt.getTime() - b.startAt.getTime() ||
      minutesBetween(b.startAt, b.endAt) - minutesBetween(a.startAt, a.endAt) ||
      a.courtId.localeCompare(b.courtId),
  );
}

function placementRows(
  assignments: RecommendationAssignment[],
  candidates: RecommendationAssignment[],
  excludedMatchId: string,
): ExistingSchedulePlacement[] {
  return [...assignments, ...candidates]
    .filter((assignment) => assignment.matchId !== excludedMatchId)
    .map((assignment) => ({
      matchId: assignment.matchId,
      courtId: assignment.courtId,
      participantIds: assignment.participantIds,
      plannedStartAt: assignment.plannedStartAt,
      plannedEndAt: assignment.plannedEndAt,
    }));
}

function minutesBetween(startAt: Date, endAt: Date): number {
  return Math.max(0, Math.round((endAt.getTime() - startAt.getTime()) / 60000));
}
