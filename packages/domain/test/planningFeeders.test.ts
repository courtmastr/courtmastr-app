// Knockout matches planned before their players are known (spec 03 PR 3b-3): after their feeders plus the rest.
import { describe, expect, it } from 'vitest';
import { createLedger, planSchedulePreview, plannerCourtWindows, type SchedulePlannerInput } from '../src';

const startAt = new Date('2026-05-01T09:00:00.000Z');
const at = (minutes: number): string => new Date(startAt.getTime() + minutes * 60_000).toISOString();
const m = (id: string, participantIds: string[], roundNumber: number, feederIds?: string[]) => ({
  id,
  categoryId: 'singles',
  participantIds,
  roundNumber,
  status: 'pending',
  createdAt: new Date('2026-04-20T10:00:00.000Z'),
  ...(feederIds ? { feederIds } : {}),
});
const plan = (matches: SchedulePlannerInput['matches'], extra: Partial<SchedulePlannerInput> = {}) =>
  planSchedulePreview({
    tournamentId: 't',
    startAt,
    courtIds: ['C1', 'C2'],
    mode: 'parallel_flexible',
    matchDurationMinutes: 30,
    courtBreakMinutes: 0,
    playerBreakMinutes: 15,
    categories: [{ categoryId: 'singles', priority: 1, minCourts: 0, allowBorrowedCourts: true }],
    matches,
    existingAssignments: [],
    ...extra,
  });
const times = (r: ReturnType<typeof planSchedulePreview>): string[] => r.assignments.map((a) => `${a.matchId} ${a.courtId} ${a.plannedStartAt}`);

describe('planner feeders', () => {
  it('plans a final with unknown players after both semifinals plus the rest', () => {
    const r = plan([m('SF1', ['a', 'b'], 1), m('SF2', ['c', 'd'], 1), m('F', [], 2, ['SF1', 'SF2'])]);
    // Both semis 0-30 on two courts; the final waits for the 30 + 15 minutes rest, on the next 30-minute slot (60).
    expect(times(r)).toEqual([`SF1 C1 ${at(0)}`, `SF2 C2 ${at(0)}`, `F C1 ${at(60)}`]);
    expect(r.unscheduled).toEqual([]);
  });

  it('retries a match whose feeder comes later in round order (a losers round fed by the same winners round)', () => {
    const r = plan([m('L1', [], 1, ['W1']), m('W1', ['a', 'b'], 1)]);
    expect(r.assignments.map((a) => `${a.matchId} ${a.plannedStartAt}`)).toEqual([`W1 ${at(0)}`, `L1 ${at(60)}`]);
  });

  it('waits for a feeder on court now, and for one planned already', () => {
    const r = plan([m('F', [], 2, ['SF1', 'SF2'])], {
      feederEndTimes: { SF1: new Date(at(40)) },
      existingAssignments: [{ matchId: 'SF2', courtId: 'C2', participantIds: ['c', 'd'], plannedStartAt: new Date(at(30)), plannedEndAt: new Date(at(60)) }],
    });
    expect(times(r)).toEqual([`F C1 ${at(90)}`]);
  });

  it('leaves a match unscheduled while a feeder has no end, and a placeholder without feeders as before', () => {
    const r = plan([m('F', ['a'], 2, ['SF1', 'SF2']), m('SF1', ['a', 'b'], 1), m('X', [], 2)]);
    expect(times(r)).toEqual([`SF1 C1 ${at(0)}`]);
    expect(r.unscheduled).toEqual([
      { matchId: 'X', categoryId: 'singles', reason: 'PLACEHOLDER_PARTICIPANTS' },
      { matchId: 'F', categoryId: 'singles', reason: 'WAITING_FOR_FEEDERS' },
    ]);
  });
});

describe('plannerCourtWindows', () => {
  it('limits a managed court to the competition own windows and clips every court', () => {
    const dayStart = new Date('2026-05-01T00:00:00.000Z');
    const ledger = {
      ...createLedger('v', '2026-05-01'),
      windows: [
        { id: 'w1', courtId: 'C1', holder: 't:me', start: 540, end: 720 },
        { id: 'w2', courtId: 'C1', holder: 'l:league', start: 720, end: 780 },
        { id: 'w3', courtId: 'C2', holder: 'l:league', start: 600, end: 660 },
      ],
    };
    const iso = (minutes: number): Date => new Date(dayStart.getTime() + minutes * 60_000);
    expect(plannerCourtWindows(ledger, ['C1', 'C2', 'C3'], 't:me', dayStart, 600, 900)).toEqual({
      C1: [{ start: iso(600), end: iso(720) }],
      C2: [],
      C3: [{ start: iso(600), end: iso(900) }],
    });
  });
});
