import { describe, expect, it } from 'vitest';
import { planSchedulePreview } from '../src';

const startAt = new Date('2026-05-01T09:00:00.000Z');

// Ported from courtmastr-platform scheduling-planner.spec.ts (9 cases, unchanged); new cases at the end.
describe('schedule planner', () => {
  it('keeps overflow categories unscheduled in locked parallel mode', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1', 'court-2'],
      mode: 'parallel_locked',
      matchDurationMinutes: 30,
      courtBreakMinutes: 0,
      playerBreakMinutes: 0,
      categories: [
        {
          categoryId: 'cat-a',
          priority: 1,
          minCourts: 2,
          allowBorrowedCourts: false,
        },
        {
          categoryId: 'cat-overflow',
          priority: 2,
          minCourts: 0,
          allowBorrowedCourts: true,
        },
      ],
      matches: [
        match('a-1', 'cat-a', ['p-1', 'p-2']),
        match('a-2', 'cat-a', ['p-3', 'p-4']),
        match('o-1', 'cat-overflow', ['p-5', 'p-6']),
      ],
      existingAssignments: [],
    });

    expect(result.assignments.map((assignment) => assignment.matchId)).toEqual(['a-1', 'a-2']);
    expect(result.assignments.every((assignment) => assignment.borrowedCourt)).toBe(false);
    expect(result.unscheduled).toEqual([
      {
        matchId: 'o-1',
        categoryId: 'cat-overflow',
        reason: 'NO_RESERVED_COURTS',
      },
    ]);
  });

  it('uses idle courts for overflow categories in flexible parallel mode', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1', 'court-2', 'court-3'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 30,
      courtBreakMinutes: 0,
      playerBreakMinutes: 0,
      categories: [
        {
          categoryId: 'cat-a',
          priority: 1,
          minCourts: 2,
          allowBorrowedCourts: false,
        },
        {
          categoryId: 'cat-overflow',
          priority: 2,
          minCourts: 0,
          allowBorrowedCourts: true,
        },
      ],
      matches: [
        match('a-1', 'cat-a', ['p-1', 'p-2']),
        match('a-2', 'cat-a', ['p-3', 'p-4']),
        match('o-1', 'cat-overflow', ['p-5', 'p-6']),
      ],
      existingAssignments: [],
    });

    expect(result.assignments).toEqual([
      assignment('a-1', 'cat-a', 'court-1', '2026-05-01T09:00:00.000Z', false),
      assignment('a-2', 'cat-a', 'court-2', '2026-05-01T09:00:00.000Z', false),
      assignment('o-1', 'cat-overflow', 'court-3', '2026-05-01T09:00:00.000Z', true),
    ]);
    expect(result.unscheduled).toEqual([]);
    expect(result.projectedEndTime).toBe('2026-05-01T09:30:00.000Z');
  });

  it('delays shared players across categories by the requested rest time', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1', 'court-2'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 30,
      courtBreakMinutes: 0,
      playerBreakMinutes: 15,
      categories: [
        {
          categoryId: 'doubles',
          priority: 1,
          minCourts: 1,
          allowBorrowedCourts: false,
        },
        {
          categoryId: 'singles',
          priority: 2,
          minCourts: 0,
          allowBorrowedCourts: true,
        },
      ],
      matches: [match('d-1', 'doubles', ['p-1', 'p-2']), match('s-1', 'singles', ['p-1', 'p-3'])],
      existingAssignments: [],
    });

    expect(result.assignments).toEqual([
      assignment('d-1', 'doubles', 'court-1', '2026-05-01T09:00:00.000Z', false),
      assignment('s-1', 'singles', 'court-2', '2026-05-01T10:00:00.000Z', true),
    ]);
  });

  it('uses the least-used available court when start times tie', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1', 'court-2'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 30,
      courtBreakMinutes: 0,
      playerBreakMinutes: 0,
      categories: [
        {
          categoryId: 'singles',
          priority: 1,
          allowBorrowedCourts: true,
          minCourts: 0,
        },
      ],
      matches: [match('s-1', 'singles', ['p-1', 'p-2'])],
      existingAssignments: [
        {
          matchId: 'existing-1',
          courtId: 'court-1',
          participantIds: ['p-3', 'p-4'],
          plannedStartAt: new Date('2026-05-01T08:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T08:30:00.000Z'),
        },
      ],
    });

    expect(result.assignments).toEqual([
      assignment('s-1', 'singles', 'court-2', '2026-05-01T09:00:00.000Z', true),
    ]);
  });

  it('blocks only the player from the next fixed court slot', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt: new Date('2026-05-01T10:00:00.000Z'),
      courtIds: ['court-1', 'court-2'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 20,
      courtBreakMinutes: 5,
      playerBreakMinutes: 15,
      categories: [
        {
          categoryId: 'pte',
          priority: 1,
          minCourts: 1,
          allowBorrowedCourts: true,
        },
        {
          categoryId: 'singles',
          priority: 2,
          minCourts: 0,
          allowBorrowedCourts: true,
        },
      ],
      matches: [
        match('pte-1', 'pte', ['player-a', 'player-b']),
        match('pte-2', 'pte', ['player-c', 'player-d']),
        match('singles-0', 'singles', ['player-f', 'player-g'], 1),
        match('singles-1', 'singles', ['player-a', 'player-e']),
      ],
      existingAssignments: [],
    });

    expect(result.assignments).toEqual([
      assignmentAt('pte-1', 'pte', 'court-1', '2026-05-01T10:00:00.000Z', false, 20),
      assignmentAt('singles-0', 'singles', 'court-2', '2026-05-01T10:00:00.000Z', true, 20),
      assignmentAt('pte-2', 'pte', 'court-1', '2026-05-01T10:25:00.000Z', false, 20),
      assignmentAt('singles-1', 'singles', 'court-2', '2026-05-01T10:50:00.000Z', true, 20),
    ]);
  });

  it('does not schedule placeholder matches with no real players', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 20,
      courtBreakMinutes: 5,
      playerBreakMinutes: 15,
      categories: [
        {
          categoryId: 'singles',
          priority: 1,
          minCourts: 1,
          allowBorrowedCourts: true,
        },
      ],
      matches: [
        match('placeholder-1', 'singles', []),
        match('singles-1', 'singles', ['player-a', 'player-b']),
      ],
      existingAssignments: [],
    });

    expect(result.assignments).toEqual([
      assignmentAt('singles-1', 'singles', 'court-1', '2026-05-01T09:00:00.000Z', false, 20),
    ]);
    expect(result.unscheduled).toEqual([
      {
        matchId: 'placeholder-1',
        categoryId: 'singles',
        reason: 'PLACEHOLDER_PARTICIPANTS',
      },
    ]);
  });

  it('reports same-slot player conflicts from existing assignments', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1', 'court-2'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 20,
      courtBreakMinutes: 5,
      playerBreakMinutes: 15,
      categories: [
        {
          categoryId: 'singles',
          priority: 1,
          minCourts: 1,
          allowBorrowedCourts: true,
        },
      ],
      matches: [match('singles-1', 'singles', ['player-b', 'player-c'])],
      existingAssignments: [
        {
          matchId: 'pte-1',
          courtId: 'court-1',
          participantIds: ['player-a', 'player-x'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:20:00.000Z'),
        },
        {
          matchId: 'elim-1',
          courtId: 'court-2',
          participantIds: ['player-a', 'player-y'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:20:00.000Z'),
        },
      ],
    });

    expect(result.validationReport.sameTimePlayerConflicts).toEqual([
      {
        slotIndex: 0,
        plannedStartAt: '2026-05-01T09:00:00.000Z',
        playerId: 'player-a',
        matchIds: ['elim-1', 'pte-1'],
      },
    ]);
  });

  it('does not schedule the same player twice in one slot when rest is disabled', () => {
    const result = planSchedulePreview({
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-1', 'court-2'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 20,
      courtBreakMinutes: 5,
      playerBreakMinutes: 0,
      categories: [
        {
          categoryId: 'pte',
          priority: 1,
          minCourts: 1,
          allowBorrowedCourts: true,
        },
        {
          categoryId: 'singles',
          priority: 2,
          minCourts: 0,
          allowBorrowedCourts: true,
        },
      ],
      matches: [
        match('pte-1', 'pte', ['player-a', 'player-b']),
        match('singles-1', 'singles', ['player-a', 'player-c']),
      ],
      existingAssignments: [],
    });

    expect(result.assignments).toEqual([
      assignmentAt('pte-1', 'pte', 'court-1', '2026-05-01T09:00:00.000Z', false, 20),
      assignmentAt('singles-1', 'singles', 'court-2', '2026-05-01T09:25:00.000Z', true, 20),
    ]);
    expect(result.validationReport.sameTimePlayerConflicts).toEqual([]);
  });

  it('produces deterministic output for the same request', () => {
    const input = {
      tournamentId: 't-1',
      startAt,
      courtIds: ['court-2', 'court-1'],
      mode: 'parallel_flexible' as const,
      matchDurationMinutes: 30,
      courtBreakMinutes: 0,
      playerBreakMinutes: 0,
      categories: [
        { categoryId: 'cat-b', priority: 2, minCourts: 1, allowBorrowedCourts: true },
        { categoryId: 'cat-a', priority: 1, minCourts: 1, allowBorrowedCourts: true },
      ],
      matches: [
        match('b-2', 'cat-b', ['p-7', 'p-8']),
        match('a-1', 'cat-a', ['p-1', 'p-2']),
        match('b-1', 'cat-b', ['p-5', 'p-6']),
      ],
      existingAssignments: [],
    };

    expect(planSchedulePreview(input)).toEqual(planSchedulePreview(input));
  });
});

function match(id: string, categoryId: string, participantIds: string[], roundNumber = 1) {
  return {
    id,
    categoryId,
    participantIds,
    roundNumber,
    status: 'pending',
    createdAt: new Date(`2026-04-20T10:${id.slice(-1).padStart(2, '0')}:00.000Z`),
  };
}

function assignment(
  matchId: string,
  categoryId: string,
  courtId: string,
  plannedStartAt: string,
  borrowedCourt: boolean,
) {
  return {
    matchId,
    categoryId,
    courtId,
    plannedStartAt,
    plannedEndAt: new Date(new Date(plannedStartAt).getTime() + 30 * 60 * 1000).toISOString(),
    borrowedCourt,
  };
}

function assignmentAt(
  matchId: string,
  categoryId: string,
  courtId: string,
  plannedStartAt: string,
  borrowedCourt: boolean,
  matchDurationMinutes: number,
) {
  return {
    matchId,
    categoryId,
    courtId,
    plannedStartAt,
    plannedEndAt: new Date(
      new Date(plannedStartAt).getTime() + matchDurationMinutes * 60 * 1000,
    ).toISOString(),
    borrowedCourt,
  };
}
