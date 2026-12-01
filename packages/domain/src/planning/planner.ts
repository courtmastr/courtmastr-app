// Court-aware schedule planner and what-if preview (competition core, slice 1). Ported from courtmastr-platform
// apps/api/src/modules/scheduling/scheduling-planner.ts. Changes from the platform:
// - court availability windows (`courtWindows`) and per-match durations (`durationMinutes`);
// - the platform's one-empty-slot rest rule is gone: rest and the court break are checked only by the shared placement
//   rule, against planned and fixed slots alike, so the ledger accepts every plan the planner returns.
// Pure: it returns the plan and the unscheduled matches with reasons and saves nothing.
import {
  findSchedulePlacementViolation,
  type ExistingSchedulePlacement,
  type ScheduleInterval,
} from './placement';

export type SchedulePlannerMode = 'sequential' | 'parallel_locked' | 'parallel_flexible';

export interface SchedulePlannerCategory {
  categoryId: string;
  priority: number;
  minCourts: number;
  maxCourts?: number;
  allowBorrowedCourts: boolean;
}

export interface SchedulePlannerMatch {
  id: string;
  categoryId: string;
  participantIds: string[];
  roundNumber: number;
  status: string;
  createdAt: Date;
  /** Overrides the input's matchDurationMinutes for this match. */
  durationMinutes?: number;
  /**
   * Feeder matches still to be decided (a knockout match whose players come from them). The match starts no earlier than
   * the last feeder's end plus playerBreakMinutes, so it can be planned before its players are known. A feeder that is
   * neither planned (in this run or already) nor in `feederEndTimes` leaves it unscheduled (WAITING_FOR_FEEDERS).
   */
  feederIds?: string[];
}

export interface SchedulePlannerAssignment {
  matchId: string;
  categoryId: string;
  courtId: string;
  plannedStartAt: string;
  plannedEndAt: string;
  borrowedCourt: boolean;
}

export interface SchedulePlannerUnscheduledMatch {
  matchId: string;
  categoryId: string;
  reason: string;
}

export interface SchedulePlannerSameTimePlayerConflict {
  slotIndex: number;
  plannedStartAt: string;
  playerId: string;
  matchIds: string[];
}

export interface SchedulePlannerValidationReport {
  sameTimePlayerConflicts: SchedulePlannerSameTimePlayerConflict[];
}

export interface SchedulePlannerResult {
  tournamentId: string;
  mode: SchedulePlannerMode;
  plannedMatchCount: number;
  unscheduledMatchCount: number;
  projectedEndTime: string | null;
  courtIdleMinutes: number;
  assignments: SchedulePlannerAssignment[];
  unscheduled: SchedulePlannerUnscheduledMatch[];
  validationReport: SchedulePlannerValidationReport;
  recommendations: [];
}

export interface SchedulePlannerInput {
  tournamentId: string;
  startAt: Date;
  courtIds: string[];
  mode: SchedulePlannerMode;
  matchDurationMinutes: number;
  courtBreakMinutes: number;
  playerBreakMinutes: number;
  categories: SchedulePlannerCategory[];
  matches: SchedulePlannerMatch[];
  existingAssignments: ExistingSchedulePlacement[];
  /** Windows in which each court may be used. A court with no entry is unrestricted. */
  courtWindows?: Record<string, ScheduleInterval[]>;
  /** When a feeder that is not planned ends (one on court now). */
  feederEndTimes?: Record<string, Date>;
}

interface InternalAssignment {
  matchId: string;
  categoryId: string;
  courtId: string;
  participantIds: string[];
  plannedStartAt: Date;
  plannedEndAt: Date;
  borrowedCourt: boolean;
}

export function planSchedulePreview(raw: SchedulePlannerInput): SchedulePlannerResult {
  // A match that already holds a fixed slot (locked, published, live) is an obstacle, never planned again.
  const fixed = new Set(raw.existingAssignments.filter((a) => a.plannedStartAt).map((a) => a.matchId));
  const input: SchedulePlannerInput = { ...raw, matches: raw.matches.filter((m) => !fixed.has(m.id)) };
  const categories = sortCategories(input.categories);
  const matchesByCategory = groupMatchesByCategory(input.matches);
  const reservedCourts = allocateReservedCourts(input.courtIds, categories, input.mode);
  const assignments: InternalAssignment[] = [];
  const unscheduled: SchedulePlannerUnscheduledMatch[] = [];
  recordPlaceholderMatches(input.matches, unscheduled);
  const slotLengthMinutes = input.matchDurationMinutes + input.courtBreakMinutes;
  const scheduledPlayersBySlot = buildScheduledPlayersBySlot(
    input.existingAssignments,
    input.startAt,
    slotLengthMinutes,
  );

  if (input.mode === 'sequential') {
    planSequential(
      input,
      categories,
      matchesByCategory,
      assignments,
      unscheduled,
      scheduledPlayersBySlot,
    );
  } else {
    planParallelReserved(
      input,
      categories,
      matchesByCategory,
      reservedCourts,
      assignments,
      scheduledPlayersBySlot,
    );
    if (input.mode === 'parallel_flexible') {
      planFlexibleBorrowing(
        input,
        categories,
        matchesByCategory,
        reservedCourts,
        assignments,
        scheduledPlayersBySlot,
      );
    }
    recordRemainingUnscheduled(
      input,
      categories,
      matchesByCategory,
      reservedCourts,
      assignments,
      unscheduled,
    );
  }

  for (const entry of unscheduled) {
    const match = input.matches.find((m) => m.id === entry.matchId);
    if (match && feederReadyAt(input, match, assignments) === undefined) entry.reason = 'WAITING_FOR_FEEDERS';
  }

  const publicAssignments = assignments.sort(compareInternalAssignments).map((assignment) => ({
    matchId: assignment.matchId,
    categoryId: assignment.categoryId,
    courtId: assignment.courtId,
    plannedStartAt: assignment.plannedStartAt.toISOString(),
    plannedEndAt: assignment.plannedEndAt.toISOString(),
    borrowedCourt: assignment.borrowedCourt,
  }));
  const projectedEndTime = assignments.reduce<Date | null>(
    (latest, assignment) =>
      !latest || assignment.plannedEndAt > latest ? assignment.plannedEndAt : latest,
    null,
  );
  const validationReport = buildValidationReport(
    [
      ...input.existingAssignments,
      ...assignments.map((assignment) => ({
        matchId: assignment.matchId,
        courtId: assignment.courtId,
        participantIds: assignment.participantIds,
        plannedStartAt: assignment.plannedStartAt,
        plannedEndAt: assignment.plannedEndAt,
      })),
    ],
    input.startAt,
    slotLengthMinutes,
  );

  return {
    tournamentId: input.tournamentId,
    mode: input.mode,
    plannedMatchCount: publicAssignments.length,
    unscheduledMatchCount: unscheduled.length,
    projectedEndTime: projectedEndTime?.toISOString() ?? null,
    courtIdleMinutes: calculateCourtIdleMinutes(input.startAt, input.courtIds, assignments),
    assignments: publicAssignments,
    unscheduled,
    validationReport,
    recommendations: [],
  };
}

function planSequential(
  input: SchedulePlannerInput,
  categories: SchedulePlannerCategory[],
  matchesByCategory: Map<string, SchedulePlannerMatch[]>,
  assignments: InternalAssignment[],
  unscheduled: SchedulePlannerUnscheduledMatch[],
  scheduledPlayersBySlot: Map<number, Set<string>>,
): void {
  let categoryStartAt = new Date(input.startAt);
  for (const category of categories) {
    const allowedCourtIds = limitCourts(input.courtIds, category.maxCourts);
    if (allowedCourtIds.length === 0) {
      pushUnscheduled(matchesByCategory.get(category.categoryId) ?? [], unscheduled, 'NO_COURTS');
      continue;
    }

    const beforeCount = assignments.length;
    planMatchesForCategory(
      input,
      category,
      allowedCourtIds,
      categoryStartAt,
      assignments,
      false,
      scheduledPlayersBySlot,
    );
    pushUnscheduled(
      matchesByCategory.get(category.categoryId) ?? [],
      unscheduled,
      'NO_ELIGIBLE_SLOT',
      assignments,
    );

    const categoryAssignments = assignments.slice(beforeCount);
    const categoryEndAt = categoryAssignments.reduce<Date | null>(
      (latest, assignment) =>
        !latest || assignment.plannedEndAt > latest ? assignment.plannedEndAt : latest,
      null,
    );
    if (categoryEndAt) {
      categoryStartAt = new Date(categoryEndAt.getTime() + input.courtBreakMinutes * 60_000);
    }
  }
}

function planParallelReserved(
  input: SchedulePlannerInput,
  categories: SchedulePlannerCategory[],
  _matchesByCategory: Map<string, SchedulePlannerMatch[]>,
  reservedCourts: Map<string, string[]>,
  assignments: InternalAssignment[],
  scheduledPlayersBySlot: Map<number, Set<string>>,
): void {
  for (const category of categories) {
    const allowedCourtIds = reservedCourts.get(category.categoryId) ?? [];
    if (allowedCourtIds.length === 0) continue;
    planMatchesForCategory(
      input,
      category,
      allowedCourtIds,
      input.startAt,
      assignments,
      false,
      scheduledPlayersBySlot,
    );
  }
}

function planFlexibleBorrowing(
  input: SchedulePlannerInput,
  categories: SchedulePlannerCategory[],
  matchesByCategory: Map<string, SchedulePlannerMatch[]>,
  reservedCourts: Map<string, string[]>,
  assignments: InternalAssignment[],
  scheduledPlayersBySlot: Map<number, Set<string>>,
): void {
  for (const category of categories) {
    if (category.minCourts > 0 && !category.allowBorrowedCourts) continue;
    const remainingMatches = unscheduledMatchesForCategory(
      matchesByCategory.get(category.categoryId) ?? [],
      assignments,
    );
    if (remainingMatches.length === 0) continue;
    const allowedCourtIds = limitCourts(input.courtIds, category.maxCourts);
    const borrowedCourtIds = allowedCourtIds.filter(
      (courtId) => !(reservedCourts.get(category.categoryId) ?? []).includes(courtId),
    );
    if (borrowedCourtIds.length === 0) continue;
    planMatchesForCategory(
      input,
      category,
      allowedCourtIds,
      input.startAt,
      assignments,
      true,
      scheduledPlayersBySlot,
    );
  }
}

function planMatchesForCategory(
  input: SchedulePlannerInput,
  category: SchedulePlannerCategory,
  allowedCourtIds: string[],
  earliestStartAt: Date,
  assignments: InternalAssignment[],
  canBorrow: boolean,
  scheduledPlayersBySlot: Map<number, Set<string>>,
): void {
  const matches = unscheduledMatchesForCategory(
    groupMatchesByCategory(input.matches).get(category.categoryId) ?? [],
    assignments,
  );
  const courtAvailability = buildCourtAvailability(
    input.startAt,
    input.courtIds,
    assignments,
    input.courtBreakMinutes,
  );
  // A match waiting for feeders not placed yet is retried after the others (a losers-bracket round has the same
  // round number as the winners round that feeds it).
  let pending = matches;
  while (pending.length > 0) {
    const deferred: SchedulePlannerMatch[] = [];
    for (const match of pending) {
      const ready = feederReadyAt(input, match, assignments);
      if (ready === undefined) {
        deferred.push(match);
        continue;
      }
      placeMatch(input, category, match, allowedCourtIds, maxDate(maxDate(earliestStartAt, input.startAt), ready ?? input.startAt), assignments, canBorrow, courtAvailability, scheduledPlayersBySlot);
    }
    if (deferred.length === pending.length) break;
    pending = deferred;
  }
}

/** When the match's feeders allow it to start: null without feeders, undefined while one of them has no end. */
function feederReadyAt(input: SchedulePlannerInput, match: SchedulePlannerMatch, assignments: InternalAssignment[]): Date | null | undefined {
  if (!match.feederIds || match.feederIds.length === 0) return null;
  let ready = new Date(0);
  for (const feederId of match.feederIds) {
    const end =
      assignments.find((a) => a.matchId === feederId)?.plannedEndAt ??
      input.existingAssignments.find((a) => a.matchId === feederId)?.plannedEndAt ??
      input.feederEndTimes?.[feederId];
    if (!end) return undefined;
    ready = maxDate(ready, new Date(end.getTime() + input.playerBreakMinutes * 60_000));
  }
  return ready;
}

function placeMatch(
  input: SchedulePlannerInput,
  category: SchedulePlannerCategory,
  match: SchedulePlannerMatch,
  allowedCourtIds: string[],
  earliestStartAt: Date,
  assignments: InternalAssignment[],
  canBorrow: boolean,
  courtAvailability: Map<string, Date>,
  scheduledPlayersBySlot: Map<number, Set<string>>,
): void {
  const placement = findBestPlacement(
    input,
    match,
    allowedCourtIds,
    earliestStartAt,
    assignments,
    courtAvailability,
    scheduledPlayersBySlot,
  );
  if (!placement) return;
  const borrowedCourt =
    canBorrow && !allowedCourtIds.slice(0, category.minCourts).includes(placement.courtId);
  assignments.push({ ...placement, borrowedCourt });
  courtAvailability.set(
    placement.courtId,
    new Date(placement.plannedEndAt.getTime() + input.courtBreakMinutes * 60_000),
  );
  updateScheduledPlayersBySlot(
    scheduledPlayersBySlot,
    placement.participantIds,
    slotIndexAt(
      placement.plannedStartAt,
      input.startAt,
      input.matchDurationMinutes + input.courtBreakMinutes,
    ),
  );
}

function findBestPlacement(
  input: SchedulePlannerInput,
  match: SchedulePlannerMatch,
  courtIds: string[],
  earliestStartAt: Date,
  assignments: InternalAssignment[],
  courtAvailability: Map<string, Date>,
  scheduledPlayersBySlot: Map<number, Set<string>>,
): Omit<InternalAssignment, 'borrowedCourt'> | null {
  let best: Omit<InternalAssignment, 'borrowedCourt'> | null = null;
  const slotLengthMinutes = input.matchDurationMinutes + input.courtBreakMinutes;

  for (const courtId of courtIds) {
    let candidateStart = nextSlotStartAtOrAfter(
      maxDate(courtAvailability.get(courtId) ?? input.startAt, earliestStartAt),
      input.startAt,
      slotLengthMinutes,
    );
    const durationMinutes = match.durationMinutes ?? input.matchDurationMinutes;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const windowStart = fitInWindows(input.courtWindows?.[courtId], candidateStart, durationMinutes);
      if (windowStart === null) break;
      if (windowStart > candidateStart) {
        candidateStart = nextSlotStartAtOrAfter(windowStart, input.startAt, slotLengthMinutes);
        continue;
      }
      const candidateEnd = new Date(candidateStart.getTime() + durationMinutes * 60_000);
      const candidateSlotIndex = slotIndexAt(candidateStart, input.startAt, slotLengthMinutes);
      if (
        hasPlayerScheduledInSlot(match.participantIds, scheduledPlayersBySlot, candidateSlotIndex)
      ) {
        candidateStart = slotStartAt(input.startAt, candidateSlotIndex + 1, slotLengthMinutes);
        continue;
      }
      const violation = findSchedulePlacementViolation({
        candidate: {
          matchId: match.id,
          courtId,
          participantIds: match.participantIds,
          plannedStartAt: candidateStart,
          plannedEndAt: candidateEnd,
        },
        assignments: [
          ...input.existingAssignments,
          ...assignments.map((assignment) => ({
            matchId: assignment.matchId,
            courtId: assignment.courtId,
            participantIds: assignment.participantIds,
            plannedStartAt: assignment.plannedStartAt,
            plannedEndAt: assignment.plannedEndAt,
          })),
        ],
        playerBreakMinutes: input.playerBreakMinutes,
        courtBreakMinutes: input.courtBreakMinutes,
      });
      if (!violation) {
        const candidate = {
          matchId: match.id,
          categoryId: match.categoryId,
          courtId,
          participantIds: match.participantIds,
          plannedStartAt: candidateStart,
          plannedEndAt: candidateEnd,
        };
        if (!best || comparePlacement(candidate, best, input, assignments) < 0) {
          best = candidate;
        }
        break;
      }

      const nextStart =
        violation.nextAvailableAt && violation.nextAvailableAt > candidateStart
          ? violation.nextAvailableAt
          : new Date(candidateStart.getTime() + durationMinutes * 60_000);
      candidateStart = nextSlotStartAtOrAfter(nextStart, input.startAt, slotLengthMinutes);
    }
  }

  return best;
}

function hasPlayerScheduledInSlot(
  participantIds: string[],
  scheduledPlayersBySlot: Map<number, Set<string>>,
  candidateSlotIndex: number,
): boolean {
  const scheduledPlayers = scheduledPlayersBySlot.get(candidateSlotIndex);
  if (!scheduledPlayers) return false;
  return participantIds.some((participantId) => scheduledPlayers.has(participantId));
}

function buildScheduledPlayersBySlot(
  assignments: ExistingSchedulePlacement[],
  startAt: Date,
  slotLengthMinutes: number,
): Map<number, Set<string>> {
  const scheduledPlayersBySlot = new Map<number, Set<string>>();
  for (const assignment of assignments) {
    if (!assignment.plannedStartAt) continue;
    updateScheduledPlayersBySlot(
      scheduledPlayersBySlot,
      assignment.participantIds,
      slotIndexAt(assignment.plannedStartAt, startAt, slotLengthMinutes),
    );
  }
  return scheduledPlayersBySlot;
}

/** The earliest start at or after `from` that fits a whole match inside one window; `from` when unrestricted. */
function fitInWindows(windows: ScheduleInterval[] | undefined, from: Date, durationMinutes: number): Date | null {
  if (!windows) return from;
  let best: Date | null = null;
  for (const window of windows) {
    const start = maxDate(from, window.start);
    if (start.getTime() + durationMinutes * 60_000 > window.end.getTime()) continue;
    if (!best || start < best) best = start;
  }
  return best;
}

function updateScheduledPlayersBySlot(
  scheduledPlayersBySlot: Map<number, Set<string>>,
  participantIds: string[],
  slotIndex: number,
): void {
  const scheduledPlayers = scheduledPlayersBySlot.get(slotIndex) ?? new Set<string>();
  for (const participantId of participantIds) {
    if (!participantId) continue;
    scheduledPlayers.add(participantId);
  }
  scheduledPlayersBySlot.set(slotIndex, scheduledPlayers);
}

function allocateReservedCourts(
  courtIds: string[],
  categories: SchedulePlannerCategory[],
  mode: SchedulePlannerMode,
): Map<string, string[]> {
  const allocation = new Map<string, string[]>();
  if (mode === 'sequential') {
    for (const category of categories) {
      allocation.set(category.categoryId, limitCourts(courtIds, category.maxCourts));
    }
    return allocation;
  }

  let offset = 0;
  for (const category of categories) {
    const requested = Math.max(0, category.minCourts);
    const capped = category.maxCourts ? Math.min(requested, category.maxCourts) : requested;
    const reserved = courtIds.slice(offset, offset + capped);
    allocation.set(category.categoryId, reserved);
    offset += reserved.length;
  }
  return allocation;
}

function recordRemainingUnscheduled(
  input: SchedulePlannerInput,
  categories: SchedulePlannerCategory[],
  matchesByCategory: Map<string, SchedulePlannerMatch[]>,
  reservedCourts: Map<string, string[]>,
  assignments: InternalAssignment[],
  unscheduled: SchedulePlannerUnscheduledMatch[],
): void {
  const plannedMatchIds = new Set(assignments.map((assignment) => assignment.matchId));

  for (const category of categories) {
    const categoryMatches = matchesByCategory.get(category.categoryId) ?? [];
    const reason =
      input.mode === 'parallel_locked' &&
      (reservedCourts.get(category.categoryId) ?? []).length === 0
        ? 'NO_RESERVED_COURTS'
        : 'NO_ELIGIBLE_SLOT';
    pushUnscheduled(categoryMatches, unscheduled, reason, undefined, plannedMatchIds);
  }
}

function pushUnscheduled(
  matches: SchedulePlannerMatch[],
  unscheduled: SchedulePlannerUnscheduledMatch[],
  reason: string,
  assignments: InternalAssignment[] = [],
  knownPlannedMatchIds?: Set<string>,
): void {
  const plannedMatchIds =
    knownPlannedMatchIds ?? new Set(assignments.map((assignment) => assignment.matchId));
  const existing = new Set(unscheduled.map((entry) => entry.matchId));
  for (const match of matches) {
    if (plannedMatchIds.has(match.id) || existing.has(match.id)) continue;
    unscheduled.push({ matchId: match.id, categoryId: match.categoryId, reason });
  }
}

function unscheduledMatchesForCategory(
  matches: SchedulePlannerMatch[],
  assignments: InternalAssignment[],
): SchedulePlannerMatch[] {
  const scheduled = new Set(assignments.map((assignment) => assignment.matchId));
  return matches.filter((match) => !scheduled.has(match.id));
}

function groupMatchesByCategory(
  matches: SchedulePlannerMatch[],
): Map<string, SchedulePlannerMatch[]> {
  const grouped = new Map<string, SchedulePlannerMatch[]>();
  for (const match of matches.filter(
    (candidate) => candidate.status === 'pending' && (candidate.participantIds.length > 0 || (candidate.feederIds?.length ?? 0) > 0),
  )) {
    const current = grouped.get(match.categoryId) ?? [];
    current.push(match);
    grouped.set(match.categoryId, current);
  }
  for (const [categoryId, categoryMatches] of grouped.entries()) {
    grouped.set(categoryId, categoryMatches.sort(compareMatches));
  }
  return grouped;
}

function recordPlaceholderMatches(
  matches: SchedulePlannerMatch[],
  unscheduled: SchedulePlannerUnscheduledMatch[],
): void {
  for (const match of matches) {
    if (match.status !== 'pending' || match.participantIds.length > 0 || (match.feederIds?.length ?? 0) > 0) continue;
    unscheduled.push({
      matchId: match.id,
      categoryId: match.categoryId,
      reason: 'PLACEHOLDER_PARTICIPANTS',
    });
  }
}

function buildValidationReport(
  assignments: ExistingSchedulePlacement[],
  startAt: Date,
  slotLengthMinutes: number,
): SchedulePlannerValidationReport {
  const matchIdsBySlotAndPlayer = new Map<number, Map<string, Set<string>>>();
  for (const assignment of assignments) {
    if (!assignment.plannedStartAt) continue;
    const slotIndex = slotIndexAt(assignment.plannedStartAt, startAt, slotLengthMinutes);
    const matchIdsByPlayer =
      matchIdsBySlotAndPlayer.get(slotIndex) ?? new Map<string, Set<string>>();
    for (const participantId of assignment.participantIds) {
      if (!participantId) continue;
      const matchIds = matchIdsByPlayer.get(participantId) ?? new Set<string>();
      matchIds.add(assignment.matchId);
      matchIdsByPlayer.set(participantId, matchIds);
    }
    matchIdsBySlotAndPlayer.set(slotIndex, matchIdsByPlayer);
  }

  const sameTimePlayerConflicts: SchedulePlannerSameTimePlayerConflict[] = [];
  for (const [slotIndex, matchIdsByPlayer] of matchIdsBySlotAndPlayer.entries()) {
    for (const [playerId, matchIds] of matchIdsByPlayer.entries()) {
      if (matchIds.size < 2) continue;
      sameTimePlayerConflicts.push({
        slotIndex,
        plannedStartAt: slotStartAt(startAt, slotIndex, slotLengthMinutes).toISOString(),
        playerId,
        matchIds: [...matchIds].sort(),
      });
    }
  }

  return {
    sameTimePlayerConflicts: sameTimePlayerConflicts.sort(
      (a, b) =>
        a.slotIndex - b.slotIndex ||
        a.playerId.localeCompare(b.playerId) ||
        a.matchIds.join(',').localeCompare(b.matchIds.join(',')),
    ),
  };
}

function buildCourtAvailability(
  startAt: Date,
  courtIds: string[],
  assignments: InternalAssignment[],
  courtBreakMinutes: number,
): Map<string, Date> {
  const availability = new Map(courtIds.map((courtId) => [courtId, new Date(startAt)]));
  for (const assignment of assignments) {
    const current = availability.get(assignment.courtId) ?? startAt;
    const nextAvailableAt = new Date(
      assignment.plannedEndAt.getTime() + courtBreakMinutes * 60_000,
    );
    if (nextAvailableAt > current) {
      availability.set(assignment.courtId, nextAvailableAt);
    }
  }
  return availability;
}

function calculateCourtIdleMinutes(
  startAt: Date,
  courtIds: string[],
  assignments: InternalAssignment[],
): number {
  const projectedEndTime = assignments.reduce<Date | null>(
    (latest, assignment) =>
      !latest || assignment.plannedEndAt > latest ? assignment.plannedEndAt : latest,
    null,
  );
  if (!projectedEndTime) return 0;

  let idleMinutes = 0;
  for (const courtId of courtIds) {
    let cursor = new Date(startAt);
    const courtAssignments = assignments
      .filter((assignment) => assignment.courtId === courtId)
      .sort(compareInternalAssignments);
    for (const assignment of courtAssignments) {
      if (assignment.plannedStartAt > cursor) {
        idleMinutes += Math.round((assignment.plannedStartAt.getTime() - cursor.getTime()) / 60000);
      }
      if (assignment.plannedEndAt > cursor) {
        cursor = assignment.plannedEndAt;
      }
    }
    if (projectedEndTime > cursor) {
      idleMinutes += Math.round((projectedEndTime.getTime() - cursor.getTime()) / 60000);
    }
  }
  return idleMinutes;
}

function sortCategories(categories: SchedulePlannerCategory[]): SchedulePlannerCategory[] {
  return [...categories].sort(
    (a, b) => a.priority - b.priority || a.categoryId.localeCompare(b.categoryId),
  );
}

function compareMatches(a: SchedulePlannerMatch, b: SchedulePlannerMatch): number {
  return (
    a.roundNumber - b.roundNumber ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    a.id.localeCompare(b.id)
  );
}

function compareInternalAssignments(a: InternalAssignment, b: InternalAssignment): number {
  return (
    a.plannedStartAt.getTime() - b.plannedStartAt.getTime() ||
    a.courtId.localeCompare(b.courtId) ||
    a.categoryId.localeCompare(b.categoryId) ||
    a.matchId.localeCompare(b.matchId)
  );
}

function comparePlacement(
  a: Omit<InternalAssignment, 'borrowedCourt'>,
  b: Omit<InternalAssignment, 'borrowedCourt'>,
  input: SchedulePlannerInput,
  assignments: InternalAssignment[],
): number {
  return (
    a.plannedStartAt.getTime() - b.plannedStartAt.getTime() ||
    courtLoad(a.courtId, input, assignments) - courtLoad(b.courtId, input, assignments) ||
    a.courtId.localeCompare(b.courtId) ||
    a.matchId.localeCompare(b.matchId)
  );
}

function courtLoad(
  courtId: string,
  input: SchedulePlannerInput,
  assignments: InternalAssignment[],
): number {
  return (
    input.existingAssignments.filter((assignment) => assignment.courtId === courtId).length +
    assignments.filter((assignment) => assignment.courtId === courtId).length
  );
}

function limitCourts(courtIds: string[], maxCourts: number | undefined): string[] {
  return maxCourts ? courtIds.slice(0, maxCourts) : [...courtIds];
}

function maxDate(a: Date, b: Date): Date {
  return a > b ? new Date(a) : new Date(b);
}

function nextSlotStartAtOrAfter(date: Date, startAt: Date, slotLengthMinutes: number): Date {
  return slotStartAt(
    startAt,
    Math.ceil(slotOffset(date, startAt, slotLengthMinutes)),
    slotLengthMinutes,
  );
}

function slotStartAt(startAt: Date, slotIndex: number, slotLengthMinutes: number): Date {
  return new Date(startAt.getTime() + slotIndex * slotLengthMinutes * 60_000);
}

function slotIndexAt(date: Date, startAt: Date, slotLengthMinutes: number): number {
  return Math.round(slotOffset(date, startAt, slotLengthMinutes));
}

function slotOffset(date: Date, startAt: Date, slotLengthMinutes: number): number {
  return (date.getTime() - startAt.getTime()) / (slotLengthMinutes * 60_000);
}
