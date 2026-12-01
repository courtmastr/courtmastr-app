// The one placement rule for generate, regenerate, manual move and live court assignment (competition core, slice 1).
// Ported from courtmastr-platform apps/api/src/modules/scheduling/scheduling-constraints.ts: NestJS exceptions became
// typed results, and rest is now checked on both sides of a commitment (the platform only checked after it).
// Every time rule is keyed on person ids, never registration ids.

/** A planned or live commitment. Times are numbers in one unit (minutes in the core, epoch ms in the planner port). */
export interface Placement {
  matchId: string;
  /** Null when the commitment holds people but no court (a match called on deck, a finished match for rest). */
  courtId: string | null;
  personIds: readonly string[];
  start: number;
  end: number;
}

/** A competition holding a court from start to end. `holder` is the competition id. */
export interface CourtWindow {
  /** Set by the ledger store so a window can be released by id. */
  id?: string;
  courtId: string;
  holder: string;
  start: number;
  end: number;
}

export type PlacementConflictCode =
  | 'COURT_OVERLAP'
  | 'PLAYER_OVERLAP'
  | 'PLAYER_REST'
  | 'OUTSIDE_WINDOW'
  | 'SCHEDULE_ASSIGNMENT_LOCKED'
  | 'MATCH_NOT_PLAYABLE';

export interface PlacementConflict {
  code: PlacementConflictCode;
  /** The match the candidate collides with (null for window and lock conflicts). */
  conflictingMatchId: string | null;
  courtId: string | null;
  personId: string | null;
  /** When the court or person is next free (null when unknown or never). */
  nextFreeAt: number | null;
  /** For OUTSIDE_WINDOW: the competition that holds the court at that time, when another one does. */
  holder?: string;
  /** Only rest may be overridden by an organizer, with a reason. */
  overridable: boolean;
}

export const intervalsOverlap = (startA: number, endA: number, startB: number, endB: number): boolean =>
  startA < endB && endA > startB;

const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);

/**
 * Every conflict between a candidate and the other commitments, in the order of `others`: per other commitment the
 * court first, then one conflict per shared person. `rest` and `courtBuffer` use the unit of the times.
 */
export function findPlacementConflicts(
  candidate: Placement,
  others: readonly Placement[],
  rest: number,
  courtBuffer = 0,
): PlacementConflict[] {
  const conflicts: PlacementConflict[] = [];
  const people = new Set(candidate.personIds);
  for (const other of others) {
    if (other.matchId === candidate.matchId) continue;
    if (
      candidate.courtId !== null &&
      other.courtId === candidate.courtId &&
      intervalsOverlap(candidate.start, candidate.end + courtBuffer, other.start, other.end + courtBuffer)
    ) {
      conflicts.push({
        code: 'COURT_OVERLAP',
        conflictingMatchId: other.matchId,
        courtId: other.courtId,
        personId: null,
        nextFreeAt: finite(other.end + courtBuffer),
        overridable: false,
      });
    }
    for (const personId of other.personIds) {
      if (!people.has(personId)) continue;
      const overlap = intervalsOverlap(candidate.start, candidate.end, other.start, other.end);
      if (!overlap && !(rest > 0 && intervalsOverlap(candidate.start, candidate.end + rest, other.start, other.end + rest))) continue;
      conflicts.push({
        code: overlap ? 'PLAYER_OVERLAP' : 'PLAYER_REST',
        conflictingMatchId: other.matchId,
        courtId: other.courtId,
        personId,
        nextFreeAt: finite(other.end + rest),
        overridable: !overlap,
      });
    }
  }
  return conflicts;
}

/**
 * The candidate's court must sit inside a window its competition holds. Courts with no window at all are not
 * managed and are not checked. A window held by another competition is named, so the operator knows who has it.
 */
export function findWindowConflict(
  candidate: Placement,
  windows: readonly CourtWindow[],
  competitionId: string,
): PlacementConflict | null {
  if (candidate.courtId === null) return null;
  const onCourt = windows.filter((w) => w.courtId === candidate.courtId);
  if (onCourt.length === 0) return null;
  if (onCourt.some((w) => w.holder === competitionId && w.start <= candidate.start && candidate.end <= w.end)) return null;
  const other = onCourt.find((w) => w.holder !== competitionId && intervalsOverlap(candidate.start, candidate.end, w.start, w.end));
  return {
    code: 'OUTSIDE_WINDOW',
    conflictingMatchId: null,
    courtId: candidate.courtId,
    personId: null,
    nextFreeAt: other ? other.end : null,
    ...(other ? { holder: other.holder } : {}),
    overridable: false,
  };
}

export interface MovableScheduleAssignment {
  assignmentId: string;
  matchId: string;
  isLocked: boolean;
  publicState: string | null;
}

export interface MovableScheduleMatch {
  matchId: string;
  status: string;
}

/** Locked or published slots never move, and a match that is playing or finished cannot be rescheduled. */
export function checkScheduleAssignmentMovable(
  assignment: MovableScheduleAssignment,
  match: MovableScheduleMatch,
): PlacementConflict | null {
  if (assignment.isLocked || assignment.publicState === 'published') {
    return { code: 'SCHEDULE_ASSIGNMENT_LOCKED', conflictingMatchId: null, courtId: null, personId: null, nextFreeAt: null, overridable: false };
  }
  if (['in_progress', 'completed', 'walkover', 'cancelled'].includes(match.status)) {
    return { code: 'MATCH_NOT_PLAYABLE', conflictingMatchId: null, courtId: null, personId: null, nextFreeAt: null, overridable: false };
  }
  return null;
}

export interface PlacementRules {
  /** Minutes a person rests between commitments. */
  restMinutes: number;
  /** Minutes a court stays empty between matches. */
  courtBufferMinutes?: number;
  /** Court windows of every competition at the venue that day, with the competition placing the candidate. */
  windows?: readonly CourtWindow[];
  competitionId?: string;
}

export interface PlacementOverride {
  reason: string;
}

export type PlacementDecision =
  | { ok: true; overridden: PlacementConflict[] }
  | { ok: false; conflicts: PlacementConflict[] };

/**
 * The one placement validator: court overlap, person overlap, rest and court window, plus the movable check when the
 * caller passes one. An organizer override with a non-empty reason lifts rest conflicts only; court and person
 * overlap are never overridable. Returns every conflict so the operator sees all of them at once.
 */
export function validatePlacement(
  candidate: Placement,
  others: readonly Placement[],
  rules: PlacementRules,
  override?: PlacementOverride,
  movable?: PlacementConflict | null,
): PlacementDecision {
  const conflicts = findPlacementConflicts(candidate, others, rules.restMinutes, rules.courtBufferMinutes ?? 0);
  if (rules.windows && rules.competitionId !== undefined) {
    const window = findWindowConflict(candidate, rules.windows, rules.competitionId);
    if (window) conflicts.push(window);
  }
  if (movable) conflicts.unshift(movable);
  return applyOverride(conflicts, override);
}

/** Applies the override rule to a list of conflicts (shared by the floor rules for attendance). */
export function applyOverride<T extends { overridable: boolean }>(
  conflicts: T[],
  override?: PlacementOverride,
): { ok: true; overridden: T[] } | { ok: false; conflicts: T[] } {
  const canOverride = override !== undefined && override.reason.trim().length > 0;
  if (conflicts.length === 0) return { ok: true, overridden: [] };
  if (canOverride && conflicts.every((c) => c.overridable)) return { ok: true, overridden: conflicts };
  return { ok: false, conflicts };
}

// ---- Platform API kept for the ported planner and its specs (Date based) ----

export interface ScheduleInterval {
  start: Date;
  end: Date;
}

export interface SchedulePlacementCandidate {
  assignmentId?: string;
  matchId: string;
  courtId: string;
  participantIds: string[];
  plannedStartAt: Date;
  plannedEndAt: Date;
}

export interface ExistingSchedulePlacement {
  assignmentId?: string;
  matchId: string;
  courtId: string | null;
  participantIds: string[];
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
}

export type SchedulePlacementViolationCode = 'COURT_OVERLAP' | 'PLAYER_OVERLAP' | 'PLAYER_REST';

export interface SchedulePlacementViolation {
  code: SchedulePlacementViolationCode;
  conflictingMatchId: string;
  conflictingCourtId: string | null;
  conflictingPlayerIds: string[];
  nextAvailableAt: Date | null;
}

export function findPlayerConflictEnd(
  participantIds: string[],
  schedules: Map<string, ScheduleInterval[]>,
  candidateStart: Date,
  candidateEnd: Date,
  breakMinutes: number,
): Date | null {
  const breakMs = breakMinutes * 60_000;
  let shifted: number | null = null;
  for (const participantId of participantIds) {
    for (const interval of schedules.get(participantId) ?? []) {
      if (!intervalsOverlap(candidateStart.getTime(), candidateEnd.getTime(), interval.start.getTime() - breakMs, interval.end.getTime() + breakMs)) continue;
      const nextStart = interval.end.getTime() + breakMs;
      if (shifted === null || nextStart > shifted) shifted = nextStart;
    }
  }
  return shifted === null ? null : new Date(shifted);
}

/** The first conflict in the platform's shape (planner and recommendations use it). */
export function findSchedulePlacementViolation(options: {
  candidate: SchedulePlacementCandidate;
  assignments: ExistingSchedulePlacement[];
  playerBreakMinutes: number;
  /** The court break, held after every slot on the court, fixed obstacles included. */
  courtBreakMinutes?: number;
}): SchedulePlacementViolation | null {
  const { candidate, assignments, playerBreakMinutes, courtBreakMinutes = 0 } = options;
  const timed = assignments.filter(
    (a) => a.plannedStartAt && a.plannedEndAt && !(candidate.assignmentId && a.assignmentId === candidate.assignmentId),
  );
  // Keyed by position: the platform allows the same match id twice (an assignment and its history).
  const others = timed.map((a, i) => ({
    matchId: String(i),
    courtId: a.courtId,
    personIds: a.participantIds,
    start: (a.plannedStartAt as Date).getTime(),
    end: (a.plannedEndAt as Date).getTime(),
  }));
  const conflicts = findPlacementConflicts(
    { matchId: '', courtId: candidate.courtId, personIds: candidate.participantIds, start: candidate.plannedStartAt.getTime(), end: candidate.plannedEndAt.getTime() },
    others,
    playerBreakMinutes * 60_000,
    courtBreakMinutes * 60_000,
  );
  const first = conflicts[0];
  if (!first) return null;
  const source = timed[Number(first.conflictingMatchId)];
  return {
    code: first.code as SchedulePlacementViolationCode,
    conflictingMatchId: source.matchId,
    conflictingCourtId: source.courtId,
    conflictingPlayerIds: conflicts
      .filter((c) => c.conflictingMatchId === first.conflictingMatchId && c.code === first.code && c.personId !== null)
      .map((c) => c.personId as string),
    nextAvailableAt: first.code === 'COURT_OVERLAP' || first.nextFreeAt === null ? null : new Date(first.nextFreeAt),
  };
}

/** Platform `assertWithinTournamentBounds` as a result: the value must fall on a UTC day from start to end. */
export function checkWithinTournamentBounds(
  startDate: Date,
  endDate: Date,
  value: Date,
  errorCode: string,
): { ok: true } | { ok: false; error: string } {
  const tournamentStart = new Date(startDate);
  tournamentStart.setUTCHours(0, 0, 0, 0);
  const tournamentEnd = new Date(endDate);
  tournamentEnd.setUTCHours(23, 59, 59, 999);
  return value < tournamentStart || value > tournamentEnd ? { ok: false, error: errorCode } : { ok: true };
}
