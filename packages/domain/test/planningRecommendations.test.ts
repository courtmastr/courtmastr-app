import { describe, expect, it } from 'vitest';
import { buildScheduleRecommendations } from '../src';

// Ported from courtmastr-platform scheduling-recommendations.spec.ts (2 cases, unchanged).
describe('schedule recommendations', () => {
  it('recommends moving a later draft match into an idle court window', () => {
    const recommendations = buildScheduleRecommendations({
      startAt: new Date('2026-05-01T09:00:00.000Z'),
      courtIds: ['court-1', 'court-2', 'court-3', 'court-4'],
      matchDurationMinutes: 30,
      playerBreakMinutes: 20,
      minCourtIdleMinutesToReport: 30,
      assignments: [],
      candidates: [
        {
          matchId: 'late-1',
          categoryId: 'cat-late',
          courtId: 'court-1',
          participantIds: ['p-1', 'p-2'],
          plannedStartAt: new Date('2026-05-01T12:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T12:30:00.000Z'),
        },
      ],
    });

    expect(recommendations).toEqual([
      {
        id: 'move-late-1-earlier',
        type: 'move_category_earlier',
        message: 'Move cat-late earlier to use idle court time.',
        affectedCategoryIds: ['cat-late'],
        affectedMatchIds: ['late-1'],
        fromStartAt: '2026-05-01T12:00:00.000Z',
        toStartAt: '2026-05-01T09:00:00.000Z',
        courtsUsed: ['court-1'],
        courtIdleMinutesSaved: 30,
        projectedEndTimeImprovementMinutes: 180,
        confidence: 'high',
        blockers: [],
      },
    ]);
  });

  it('does not recommend a move that violates player rest', () => {
    const recommendations = buildScheduleRecommendations({
      startAt: new Date('2026-05-01T09:00:00.000Z'),
      courtIds: ['court-1', 'court-2'],
      matchDurationMinutes: 30,
      playerBreakMinutes: 20,
      minCourtIdleMinutesToReport: 30,
      assignments: [
        {
          matchId: 'early-1',
          categoryId: 'cat-early',
          courtId: 'court-1',
          participantIds: ['p-1', 'p-3'],
          plannedStartAt: new Date('2026-05-01T09:00:00.000Z'),
          plannedEndAt: new Date('2026-05-01T09:30:00.000Z'),
        },
      ],
      candidates: [
        {
          matchId: 'late-1',
          categoryId: 'cat-late',
          courtId: 'court-2',
          participantIds: ['p-1', 'p-2'],
          plannedStartAt: new Date('2026-05-01T09:40:00.000Z'),
          plannedEndAt: new Date('2026-05-01T10:10:00.000Z'),
        },
      ],
    });

    expect(recommendations).toEqual([]);
  });
});
