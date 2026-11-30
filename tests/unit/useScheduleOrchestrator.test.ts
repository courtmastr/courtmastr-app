import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Category, Court, Match } from '@/types';

const baseDate = new Date('2026-02-27T10:00:00.000Z');

const runtime = vi.hoisted(() => ({
  matches: [] as Match[],
  currentUserId: 'admin-1',
}));

const mockDeps = vi.hoisted(() => ({
  generateSchedule: vi.fn(),
  publishSchedule: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    matches: runtime.matches,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

vi.mock('@/stores/schedule', () => ({
  useMatchScheduleStore: () => ({
    generateSchedule: mockDeps.generateSchedule,
    publishSchedule: mockDeps.publishSchedule,
  }),
}));

const makeCategory = (overrides: Partial<Category> = {}): Category => ({
  id: 'cat-1',
  tournamentId: 't-1',
  name: "Men's Doubles",
  type: 'doubles',
  gender: 'men',
  ageGroup: 'open',
  format: 'pool_to_elimination',
  seedingEnabled: true,
  status: 'active',
  poolStageId: 0,
  levelingStatus: 'generated',
  createdAt: baseDate,
  updatedAt: baseDate,
  ...overrides,
});

const makeCourt = (id: string, number: number): Court => ({
  id,
  tournamentId: 't-1',
  name: `Court ${number}`,
  number,
  status: 'available',
  createdAt: baseDate,
  updatedAt: baseDate,
});

const makeMatch = (overrides: Partial<Match> = {}): Match => ({
  id: overrides.id ?? 'm-1',
  tournamentId: 't-1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: {
    bracket: 'winners',
    round: 1,
    position: 1,
  },
  participant1Id: 'r-1',
  participant2Id: 'r-2',
  status: 'ready',
  scores: [],
  createdAt: baseDate,
  updatedAt: baseDate,
  ...overrides,
});

const runParams = {
  selectedCategoryIds: ['cat-1'],
  startTime: new Date('2026-03-01T09:00:00.000Z'),
  matchDurationMinutes: 30,
  bufferMinutes: 5,
  concurrency: 2,
  isReflowContext: false,
  allowPublishedChanges: false,
};

describe('useScheduleOrchestrator', () => {
  beforeEach(() => {
    runtime.matches = [];
    mockDeps.showToast.mockReset();
    mockDeps.publishSchedule.mockReset().mockResolvedValue({ publishedCount: 1 });
    // The server writes draft times; the store refetches the matches. Simulate that by planning the scope's matches.
    mockDeps.generateSchedule.mockReset().mockImplementation(async (_t: string, input: { categoryIds: string[]; levelIds?: string[]; startTime: Date; courtIds: string[] }) => {
      let scheduled = 0;
      runtime.matches.forEach((match, index) => {
        if (!input.categoryIds.includes(match.categoryId)) return;
        if (input.levelIds && !input.levelIds.includes(match.levelId ?? '')) return;
        runtime.matches[index] = {
          ...match,
          plannedStartAt: input.startTime,
          plannedEndAt: new Date(input.startTime.getTime() + 30 * 60_000),
          plannedCourtId: input.courtIds[0],
          scheduleStatus: 'draft',
        };
        scheduled += 1;
      });
      return { scheduleVersion: 7, scheduledCount: scheduled, unscheduled: [] };
    });
  });

  it('runs the server scheduler once per level scope, one after another', async () => {
    runtime.matches = [
      makeMatch({ id: 'level-1-a', levelId: 'level-1' }),
      makeMatch({ id: 'level-2-a', levelId: 'level-2' }),
    ];
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator('t-1', [makeCourt('court-1', 1), makeCourt('court-2', 2)], [makeCategory()]);

    const result = await orchestrator.run(runParams);

    expect(mockDeps.generateSchedule).toHaveBeenCalledTimes(2);
    const [first, second] = mockDeps.generateSchedule.mock.calls.map((call) => call[1]);
    expect(first).toMatchObject({ categoryIds: ['cat-1'], levelIds: ['level-1'], courtIds: ['court-1', 'court-2'] });
    expect(second).toMatchObject({ categoryIds: ['cat-1'], levelIds: ['level-2'] });
    // Every scope starts at the run's start: the server plans each around the matches already planned.
    expect(second.startTime.toISOString()).toBe(runParams.startTime.toISOString());
    expect(first.includePublished).toBe(false);
    expect(result.stats.scheduledCount).toBe(2);
    expect(orchestrator.hasDraft.value).toBe(true);
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Draft updated: 2 matches scheduled');
  });

  it('schedules a category without levels as one scope', async () => {
    runtime.matches = [makeMatch({ id: 'base-a' })];
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator(
      't-1',
      [makeCourt('court-1', 1)],
      [makeCategory({ format: 'single_elimination', levelingStatus: undefined })]
    );

    await orchestrator.run(runParams);

    expect(mockDeps.generateSchedule).toHaveBeenCalledTimes(1);
    expect(mockDeps.generateSchedule.mock.calls[0][1].levelIds).toBeUndefined();
  });

  it('sums the feeder waits of every scope into the draft summary (T-09)', async () => {
    runtime.matches = [
      makeMatch({ id: 'level-1-a', levelId: 'level-1' }),
      makeMatch({ id: 'level-2-a', levelId: 'level-2' }),
    ];
    const plan = mockDeps.generateSchedule.getMockImplementation()!;
    mockDeps.generateSchedule.mockImplementation(async (...args: Parameters<typeof plan>) => ({
      ...(await plan(...args)),
      waitedForFeeders: 1,
      minRestTimeMinutes: 15,
    }));
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator('t-1', [makeCourt('court-1', 1)], [makeCategory()]);

    await orchestrator.run(runParams);

    expect(orchestrator.lastResult.value).toMatchObject({ waitedForFeeders: 2, restMinutes: 15 });
  });

  it('publishes the draft version the run produced', async () => {
    runtime.matches = [makeMatch({ id: 'base-a' })];
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator('t-1', [makeCourt('court-1', 1)], [makeCategory({ levelingStatus: undefined })]);

    await orchestrator.run(runParams);
    await orchestrator.publish(['cat-1']);

    expect(mockDeps.publishSchedule).toHaveBeenCalledWith('t-1', ['cat-1'], 7);
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Schedule published for 1 matches.');
  });

  it('asks the server to re-plan published matches only when published changes are allowed', async () => {
    runtime.matches = [makeMatch({ id: 'base-a' })];
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator('t-1', [makeCourt('court-1', 1)], [makeCategory({ levelingStatus: undefined })]);

    await orchestrator.run({ ...runParams, isReflowContext: true, allowPublishedChanges: true });

    expect(mockDeps.generateSchedule.mock.calls[0][1]).toMatchObject({ includePublished: true, respectLockedTimes: true });
  });

  it('says nothing was eligible, not success, when the server planned no match', async () => {
    runtime.matches = [makeMatch({ id: 'base-a' })];
    mockDeps.generateSchedule.mockResolvedValueOnce({ scheduleVersion: 8, scheduledCount: 0, unscheduled: [] });
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator('t-1', [makeCourt('court-1', 1)], [makeCategory({ levelingStatus: undefined })]);

    await orchestrator.run(runParams);

    expect(mockDeps.showToast).toHaveBeenCalledWith('info', 'Nothing was eligible to move: published and locked matches keep their times.');
    expect(mockDeps.showToast).not.toHaveBeenCalledWith('success', expect.anything());
    expect(orchestrator.hasDraft.value).toBe(false);
  });

  it('toasts and rethrows a scheduler failure', async () => {
    runtime.matches = [makeMatch({ id: 'base-a' })];
    mockDeps.generateSchedule.mockRejectedValueOnce(new Error('No available courts to schedule'));
    const { useScheduleOrchestrator } = await import('@/scheduling/useScheduleOrchestrator');
    const orchestrator = useScheduleOrchestrator('t-1', [makeCourt('court-1', 1)], [makeCategory({ levelingStatus: undefined })]);

    await expect(orchestrator.run(runParams)).rejects.toThrow('No available courts to schedule');
    expect(mockDeps.showToast).toHaveBeenCalledWith('error', 'No available courts to schedule');
  });
});
