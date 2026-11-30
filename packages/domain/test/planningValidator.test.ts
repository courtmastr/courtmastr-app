import { describe, expect, it } from 'vitest';
import { planSchedulePreview, validatePlacement, type Placement } from '../src';

const slot = (matchId: string, courtId: string | null, personIds: string[], start: number, end: number): Placement => ({ matchId, courtId, personIds, start, end });

describe('validatePlacement', () => {
  const day = [slot('D1', 'C2', ['pat', 'lee', 'tao', 'uma'], 600, 630)];

  it('checks rest on both sides of a commitment and says when the person is next free', () => {
    const before = validatePlacement(slot('SF1', 'C1', ['pat', 'quinn'], 560, 590), day, { restMinutes: 15 });
    expect(before).toEqual({
      ok: false,
      conflicts: [{ code: 'PLAYER_REST', conflictingMatchId: 'D1', courtId: 'C2', personId: 'pat', nextFreeAt: 645, overridable: true }],
    });
    expect(validatePlacement(slot('SF1', 'C1', ['pat', 'quinn'], 555, 585), day, { restMinutes: 15 })).toEqual({ ok: true, overridden: [] });
  });

  it('returns every conflict: the court, then each shared person', () => {
    const result = validatePlacement(slot('X', 'C2', ['pat', 'tao'], 610, 640), day, { restMinutes: 15 });
    expect(result.ok ? [] : result.conflicts.map((c) => [c.code, c.personId])).toEqual([
      ['COURT_OVERLAP', null],
      ['PLAYER_OVERLAP', 'pat'],
      ['PLAYER_OVERLAP', 'tao'],
    ]);
  });

  it('lets an organizer override rest with a reason, never an overlap, never without a reason', () => {
    const rest = slot('SF1', 'C1', ['pat'], 560, 590);
    expect(validatePlacement(rest, day, { restMinutes: 15 }, { reason: 'player asked' })).toMatchObject({ ok: true, overridden: [{ code: 'PLAYER_REST' }] });
    expect(validatePlacement(rest, day, { restMinutes: 15 }, { reason: '  ' }).ok).toBe(false);
    expect(validatePlacement(slot('SF1', 'C1', ['pat'], 610, 640), day, { restMinutes: 15 }, { reason: 'please' }).ok).toBe(false);
  });

  it('keeps a slot inside a window its competition holds and names the competition that holds the court', () => {
    const windows = [
      { courtId: 'C1', holder: 'tournament', start: 540, end: 720 },
      { courtId: 'C1', holder: 'league', start: 720, end: 780 },
    ];
    const rules = { restMinutes: 15, windows, competitionId: 'tournament' };
    expect(validatePlacement(slot('SF2', 'C1', ['rae'], 690, 720), [], rules).ok).toBe(true);
    expect(validatePlacement(slot('SF2', 'C1', ['rae'], 720, 750), [], rules)).toMatchObject({
      ok: false,
      conflicts: [{ code: 'OUTSIDE_WINDOW', courtId: 'C1', holder: 'league', nextFreeAt: 780, overridable: false }],
    });
    // A court with no window at all is not managed and is not checked.
    expect(validatePlacement(slot('SF2', 'C9', ['rae'], 720, 750), [], rules).ok).toBe(true);
  });
});

describe('planSchedulePreview additions', () => {
  const base = {
    tournamentId: 't-1',
    startAt: new Date('2026-05-01T09:00:00.000Z'),
    mode: 'parallel_flexible' as const,
    matchDurationMinutes: 30,
    courtBreakMinutes: 0,
    categories: [{ categoryId: 'singles', priority: 1, minCourts: 0, allowBorrowedCourts: true }],
  };
  const match = (id: string, participantIds: string[], durationMinutes?: number) => ({
    id,
    categoryId: 'singles',
    participantIds,
    roundNumber: 1,
    status: 'pending',
    createdAt: new Date('2026-04-20T10:00:00.000Z'),
    ...(durationMinutes ? { durationMinutes } : {}),
  });

  it('places a person before their fixed later slot when the rest allows it (the platform pushed them after it)', () => {
    const result = planSchedulePreview({
      ...base,
      courtIds: ['C1'],
      playerBreakMinutes: 15,
      matches: [match('SF1', ['pat', 'quinn'])],
      existingAssignments: [
        { matchId: 'D1', courtId: 'C2', participantIds: ['pat', 'lee'], plannedStartAt: new Date('2026-05-01T10:00:00.000Z'), plannedEndAt: new Date('2026-05-01T10:30:00.000Z') },
      ],
    });
    expect(result.assignments.map((a) => [a.matchId, a.plannedStartAt])).toEqual([['SF1', '2026-05-01T09:00:00.000Z']]);
  });

  it('only uses a court inside its windows', () => {
    const result = planSchedulePreview({
      ...base,
      courtIds: ['C1'],
      playerBreakMinutes: 0,
      courtWindows: { C1: [{ start: new Date('2026-05-01T09:30:00.000Z'), end: new Date('2026-05-01T10:30:00.000Z') }] },
      matches: [match('m1', ['a', 'b']), match('m2', ['c', 'd']), match('m3', ['e', 'f'])],
      existingAssignments: [],
    });
    expect(result.assignments.map((a) => [a.matchId, a.plannedStartAt])).toEqual([
      ['m1', '2026-05-01T09:30:00.000Z'],
      ['m2', '2026-05-01T10:00:00.000Z'],
    ]);
    expect(result.unscheduled).toEqual([{ matchId: 'm3', categoryId: 'singles', reason: 'NO_ELIGIBLE_SLOT' }]);
  });

  it('uses each match its own duration', () => {
    const result = planSchedulePreview({
      ...base,
      courtIds: ['C1'],
      playerBreakMinutes: 0,
      matches: [match('m1', ['a', 'b'], 45), match('m2', ['c', 'd'])],
      existingAssignments: [],
    });
    expect(result.assignments.map((a) => [a.matchId, a.plannedStartAt, a.plannedEndAt])).toEqual([
      ['m1', '2026-05-01T09:00:00.000Z', '2026-05-01T09:45:00.000Z'],
      ['m2', '2026-05-01T10:00:00.000Z', '2026-05-01T10:30:00.000Z'],
    ]);
  });
});
