import { describe, expect, it } from 'vitest';
import {
  checkScheduleAssignmentMovable,
  checkWithinTournamentBounds,
  findPlayerConflictEnd,
  findSchedulePlacementViolation,
  intervalsOverlap,
} from '../src';

// Ported from courtmastr-platform scheduling-constraints.spec.ts (9 cases). NestJS exceptions became typed results.
describe('scheduling constraints', () => {
  it('detects same-court overlap', () => {
    const violation = findSchedulePlacementViolation({
      candidate: {
        matchId: 'match-2',
        courtId: 'court-1',
        participantIds: ['player-3', 'player-4'],
        plannedStartAt: new Date('2026-05-01T09:15:00.000Z'),
        plannedEndAt: new Date('2026-05-01T09:45:00.000Z'),
      },
      assignments: [
        {
          assignmentId: 'assignment-1',
          matchId: 'match-1',
          courtId: 'court-1',
          participantIds: ['player-1', 'player-2'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
        },
      ],
      playerBreakMinutes: 0,
    });

    expect(violation).toMatchObject({
      code: 'COURT_OVERLAP',
      conflictingMatchId: 'match-1',
      conflictingCourtId: 'court-1',
    });
  });

  it('detects same-player overlap across categories', () => {
    const violation = findSchedulePlacementViolation({
      candidate: {
        matchId: 'mens-singles-1',
        courtId: 'court-2',
        participantIds: ['player-1', 'player-5'],
        plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
        plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
      },
      assignments: [
        {
          assignmentId: 'assignment-1',
          matchId: 'mens-doubles-1',
          courtId: 'court-1',
          participantIds: ['player-1', 'player-2', 'player-3', 'player-4'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
        },
      ],
      playerBreakMinutes: 0,
    });

    expect(violation).toMatchObject({
      code: 'PLAYER_OVERLAP',
      conflictingMatchId: 'mens-doubles-1',
      conflictingPlayerIds: ['player-1'],
    });
  });

  it('detects player rest violations after the previous match ends', () => {
    const violation = findSchedulePlacementViolation({
      candidate: {
        matchId: 'mens-singles-1',
        courtId: 'court-2',
        participantIds: ['player-1', 'player-5'],
        plannedStartAt: new Date('2026-05-01T09:40:00.000Z'),
        plannedEndAt: new Date('2026-05-01T10:10:00.000Z'),
      },
      assignments: [
        {
          assignmentId: 'assignment-1',
          matchId: 'mens-doubles-1',
          courtId: 'court-1',
          participantIds: ['player-1', 'player-2', 'player-3', 'player-4'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
        },
      ],
      playerBreakMinutes: 20,
    });

    expect(violation).toMatchObject({
      code: 'PLAYER_REST',
      conflictingMatchId: 'mens-doubles-1',
      conflictingPlayerIds: ['player-1'],
      nextAvailableAt: new Date('2026-05-01T09:50:00.000Z'),
    });
  });

  it('skips the candidate assignment when checking conflicts', () => {
    const violation = findSchedulePlacementViolation({
      candidate: {
        assignmentId: 'assignment-1',
        matchId: 'match-1',
        courtId: 'court-1',
        participantIds: ['player-1', 'player-2'],
        plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
        plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
      },
      assignments: [
        {
          assignmentId: 'assignment-1',
          matchId: 'match-1',
          courtId: 'court-1',
          participantIds: ['player-1', 'player-2'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
        },
      ],
      playerBreakMinutes: 20,
    });

    expect(violation).toBeNull();
  });

  it('rejects locked or published assignments as not movable', () => {
    expect(
      checkScheduleAssignmentMovable(
        { assignmentId: 'assignment-1', matchId: 'match-1', isLocked: true, publicState: 'published' },
        { matchId: 'match-1', status: 'scheduled' },
      ),
    ).toMatchObject({ code: 'SCHEDULE_ASSIGNMENT_LOCKED' });
  });

  it('rejects final match states as not playable', () => {
    expect(
      checkScheduleAssignmentMovable(
        { assignmentId: 'assignment-1', matchId: 'match-1', isLocked: false, publicState: 'draft' },
        { matchId: 'match-1', status: 'completed' },
      ),
    ).toMatchObject({ code: 'MATCH_NOT_PLAYABLE' });
  });

  it('finds the latest player conflict end including rest buffers', () => {
    const conflictEnd = findPlayerConflictEnd(
      ['player-1'],
      new Map([
        [
          'player-1',
          [
            {
              start: new Date('2026-05-01T09:00:00.000Z'),
              end: new Date('2026-05-01T09:30:00.000Z'),
            },
          ],
        ],
      ]),
      new Date('2026-05-01T09:40:00.000Z'),
      new Date('2026-05-01T10:10:00.000Z'),
      20,
    );

    expect(conflictEnd).toEqual(new Date('2026-05-01T09:50:00.000Z'));
  });

  it('detects interval overlap and adjacency', () => {
    const t = (iso: string): number => new Date(iso).getTime();
    expect(
      intervalsOverlap(t('2026-05-01T09:00:00.000Z'), t('2026-05-01T09:30:00.000Z'), t('2026-05-01T09:29:59.000Z'), t('2026-05-01T10:00:00.000Z')),
    ).toBe(true);
    expect(
      intervalsOverlap(t('2026-05-01T09:00:00.000Z'), t('2026-05-01T09:30:00.000Z'), t('2026-05-01T09:30:00.000Z'), t('2026-05-01T10:00:00.000Z')),
    ).toBe(false);
  });

  it('rejects times outside tournament bounds', () => {
    expect(
      checkWithinTournamentBounds(
        new Date('2026-05-01T00:00:00.000Z'),
        new Date('2026-05-02T00:00:00.000Z'),
        new Date('2026-05-03T00:00:00.000Z'),
        'INVALID_START_AT',
      ),
    ).toEqual({ ok: false, error: 'INVALID_START_AT' });
  });
});
