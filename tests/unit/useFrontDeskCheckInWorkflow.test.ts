import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, ref, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import { formatCheckInDateKey } from '@courtmastr/domain';
import type { Match, Registration } from '@/types';
import {
  createUndoState,
  computeFrontDeskStats,
  findRegistrationByTypedQuery,
  makeBatchRunner,
  parseScanInput,
  useFrontDeskCheckInWorkflow,
} from '@/features/checkin/composables/useFrontDeskCheckInWorkflow';

interface WorkflowHarnessOptions {
  registrations: Ref<Registration[]>;
  matches: Ref<Match[]>;
  getParticipantName: (registrationId: string) => string;
  getCategoryName: (categoryId: string) => string;
  getPlayerName?: (playerId: string) => string;
  checkInRegistration: (registrationId: string, participantId?: string) => Promise<void>;
  undoCheckInRegistration: (registrationId: string) => Promise<void>;
  claimBib: (playerId: string, from: number) => Promise<number>;
}

const mountWorkflowHarness = (options: WorkflowHarnessOptions) => {
  let workflow: ReturnType<typeof useFrontDeskCheckInWorkflow> | null = null;

  const Harness = defineComponent({
    setup() {
      workflow = useFrontDeskCheckInWorkflow({
        registrations: options.registrations,
        matches: options.matches,
        getParticipantName: options.getParticipantName,
        getCategoryName: options.getCategoryName,
        getPlayerName: options.getPlayerName,
        checkInRegistration: options.checkInRegistration,
        undoCheckInRegistration: options.undoCheckInRegistration,
        claimBib: options.claimBib,
      });
      return () => null;
    },
  });

  const wrapper = mount(Harness);
  // workflow is assigned inside setup() so TypeScript can't track it via control flow;
  // use non-null assertion since mount() calls setup() synchronously
  return { wrapper, workflow: workflow! };
};

describe('parseScanInput', () => {
  it('parses explicit registration token payload', () => {
    expect(parseScanInput('reg:abc123')).toEqual({ kind: 'registration', value: 'abc123' });
  });

  it('parses bib payload', () => {
    expect(parseScanInput('102')).toEqual({ kind: 'bib', value: 102 });
  });

  it('rejects empty input', () => {
    expect(parseScanInput('   ')).toBeNull();
  });
});

describe('computeFrontDeskStats', () => {
  it('uses approved_total semantics for rate', () => {
    expect(computeFrontDeskStats({ approved: 5, checkedIn: 10, noShow: 2 })).toEqual({
      approvedTotal: 17,
      checkedIn: 10,
      noShow: 2,
      ratePercent: 59,
    });
  });

  it('handles zero denominator', () => {
    expect(computeFrontDeskStats({ approved: 0, checkedIn: 0, noShow: 0 })).toEqual({
      approvedTotal: 0,
      checkedIn: 0,
      noShow: 0,
      ratePercent: 0,
    });
  });
});

describe('makeBatchRunner', () => {
  it('returns partial success summary when one mutation fails', async () => {
    const runBatch = makeBatchRunner(async (id: string) => {
      if (id === 'r2') {
        throw new Error('network');
      }
    });

    await expect(runBatch(['r1', 'r2', 'r3'])).resolves.toEqual({
      successIds: ['r1', 'r3'],
      failed: [{ id: 'r2', reason: 'network' }],
    });
  });
});

describe('createUndoState', () => {
  it('creates item and bulk undo tokens with expected windows', () => {
    const undo = createUndoState();
    const itemToken = undo.startItemUndo('r1', 5000);
    const bulkToken = undo.startBulkUndo(['r1', 'r2'], 10000);

    expect(itemToken.registrationId).toBe('r1');
    expect(itemToken.expiresInMs).toBe(5000);
    expect(bulkToken.registrationIds).toEqual(['r1', 'r2']);
    expect(bulkToken.expiresInMs).toBe(10000);
  });
});

describe('useFrontDeskCheckInWorkflow', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps undo for the latest check-in with no time limit (item 26)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-27T12:00:00.000Z'));

    const registrations = ref<Registration[]>([
      {
        id: 'reg-1',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p1',
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
    ]);
    const matches = ref<Match[]>([]);

    const checkInRegistration = vi.fn(async (registrationId: string): Promise<void> => {
      const registration = registrations.value.find((item) => item.id === registrationId);
      if (registration) registration.status = 'checked_in';
    });
    const undoCheckInRegistration = vi.fn(async (registrationId: string): Promise<void> => {
      const registration = registrations.value.find((item) => item.id === registrationId);
      if (registration) registration.status = 'approved';
    });
    const claimBib = vi.fn(async (playerId: string, from: number): Promise<number> => {
      const registration = registrations.value.find((item) => item.playerId === playerId);
      if (registration) registration.bibNumber = from;
      return from;
    });

    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches,
      getParticipantName: () => 'Aanya Karthik',
      getCategoryName: () => "Women's Singles",
      checkInRegistration,
      undoCheckInRegistration,
      claimBib,
    });

    await workflow.checkInOne('reg-1', 101);
    // The bib is decided on the server (slice 2a): the desk only says where its range starts.
    expect(claimBib).toHaveBeenCalledWith('p1', 101);
    vi.advanceTimersByTime(10 * 60_000);

    expect(workflow.recentItems.value[0]?.canUndo).toBe(true);
    await workflow.undoItem('reg-1');
    expect(undoCheckInRegistration).toHaveBeenCalledWith('reg-1');
    wrapper.unmount();
  });

  it('checks in one doubles player only, shows "1 of 2 here" and counts people (T-42)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-27T18:00:00.000Z'));
    const todayKey = formatCheckInDateKey(new Date());
    const registrations = ref<Registration[]>([
      {
        id: 'reg-pair',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'team',
        playerId: 'chloe',
        partnerPlayerId: 'daniel',
        bibNumber: 102,
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
      {
        id: 'reg-solo',
        tournamentId: 't1',
        categoryId: 'cat-2',
        participantType: 'player',
        playerId: 'ada',
        bibNumber: 103,
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
    ]);
    // Like the API: the day's checkedInAt is stamped at the first arrival, presence is per player.
    const checkInRegistration = vi.fn(async (registrationId: string, participantId?: string): Promise<void> => {
      const reg = registrations.value.find((r) => r.id === registrationId);
      if (!reg) return;
      const ids = participantId ? [participantId] : [reg.playerId, reg.partnerPlayerId].filter((id): id is string => Boolean(id));
      const current = reg.dailyCheckIns?.[todayKey];
      const presence = { ...(current?.presence ?? {}) };
      for (const id of ids) presence[id] = true;
      reg.dailyCheckIns = { [todayKey]: { checkedInAt: current?.checkedInAt ?? new Date(), source: 'admin', presence } };
    });
    const names: Record<string, string> = { chloe: 'Chloe Lim', daniel: 'Daniel Okafor', ada: 'Ada Park' };
    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches: ref<Match[]>([]),
      getParticipantName: (id) => id,
      getPlayerName: (id) => names[id] ?? id,
      getCategoryName: () => "Mixed Doubles",
      checkInRegistration,
      undoCheckInRegistration: vi.fn(async () => {}),
      claimBib: vi.fn(async (_playerId: string, from: number) => from),
    });

    expect(workflow.stats.value.approvedTotal).toBe(3);
    const result = await workflow.processScan('Chloe Lim');

    expect(checkInRegistration).toHaveBeenCalledWith('reg-pair', 'chloe');
    expect(result.partnerNotHere).toEqual({ playerId: 'daniel', name: 'Daniel Okafor' });
    const rows = workflow.bulkRows.value;
    expect(rows.find((r) => r.playerId === 'chloe')?.status).toBe('checked_in');
    expect(rows.find((r) => r.playerId === 'daniel')?.status).toBe('approved');
    expect(rows.find((r) => r.playerId === 'daniel')?.pairLabel).toBe('1 of 2 here');
    expect(workflow.stats.value.checkedIn).toBe(1);
    expect(workflow.stats.value.ratePercent).toBe(33);

    await workflow.checkInOne('daniel');
    expect(workflow.bulkRows.value.find((r) => r.playerId === 'daniel')?.status).toBe('checked_in');
    expect(workflow.bulkRows.value.find((r) => r.playerId === 'daniel')?.pairLabel).toBeNull();
    expect(workflow.stats.value.checkedIn).toBe(2);
    // Only the latest check-in can be undone.
    expect(workflow.recentItems.value.filter((item) => item.canUndo)).toHaveLength(1);
    wrapper.unmount();
  });

  it('counts a player in singles and doubles as one person, one bulk row, one bulk check-in (QA-06)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-27T18:00:00.000Z'));
    const todayKey = formatCheckInDateKey(new Date());
    const base = { tournamentId: 't1', status: 'approved' as const, registeredBy: 'admin-1', registeredAt: new Date('2026-02-27T10:00:00.000Z') };
    const registrations = ref<Registration[]>([
      { ...base, id: 'reg-singles', categoryId: 'cat-s', participantType: 'player', playerId: 'eli' },
      { ...base, id: 'reg-doubles', categoryId: 'cat-d', participantType: 'team', playerId: 'eli', partnerPlayerId: 'june' },
    ]);
    const checkInRegistration = vi.fn(async (registrationId: string, participantId?: string): Promise<void> => {
      const reg = registrations.value.find((r) => r.id === registrationId);
      if (!reg) return;
      const ids = participantId ? [participantId] : [reg.playerId, reg.partnerPlayerId].filter((id): id is string => Boolean(id));
      const current = reg.dailyCheckIns?.[todayKey];
      const presence = { ...(current?.presence ?? {}) };
      for (const id of ids) presence[id] = true;
      reg.dailyCheckIns = { [todayKey]: { checkedInAt: current?.checkedInAt ?? new Date(), source: 'admin', presence } };
    });
    const names: Record<string, string> = { eli: 'Eli Alder', june: 'June Juniper' };
    const categories: Record<string, string> = { 'cat-s': 'Singles', 'cat-d': 'Doubles' };
    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches: ref<Match[]>([]),
      getParticipantName: (id) => id,
      getPlayerName: (id) => names[id] ?? id,
      getCategoryName: (id) => categories[id] ?? id,
      checkInRegistration,
      undoCheckInRegistration: vi.fn(async () => {}),
      claimBib: vi.fn(async (_playerId: string, from: number) => from),
    });

    expect(workflow.stats.value.approvedTotal).toBe(2);
    const eli = workflow.bulkRows.value.filter((r) => r.playerId === 'eli');
    expect(eli).toHaveLength(1);
    expect(eli[0].category).toBe('Singles, Doubles');

    // Select all used to send Eli twice: the second send failed with "Already checked in today".
    const result = await workflow.bulkCheckIn(['eli', 'eli', 'june']);
    expect(result.failed).toEqual([]);
    expect(result.successIds).toEqual(['eli', 'june']);
    expect(workflow.stats.value.checkedIn).toBe(2);
    expect(workflow.stats.value.ratePercent).toBe(100);
    wrapper.unmount();
  });

  it('loads Recent Check-ins from today\'s check-ins after a reload', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-27T18:00:00.000Z'));
    const todayKey = formatCheckInDateKey(new Date());
    const registrations = ref<Registration[]>([
      {
        id: 'reg-1',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p1',
        bibNumber: 101,
        status: 'checked_in',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
        dailyCheckIns: { [todayKey]: { checkedInAt: new Date('2026-02-27T17:30:00.000Z'), source: 'admin' } },
      },
    ]);
    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches: ref<Match[]>([]),
      getParticipantName: () => 'Aanya Karthik',
      getCategoryName: () => 'Singles',
      checkInRegistration: vi.fn(async () => {}),
      undoCheckInRegistration: vi.fn(async () => {}),
      claimBib: vi.fn(async (_playerId: string, from: number) => from),
    });
    const [item] = workflow.recentItems.value;
    expect(item?.name).toBe('Aanya Karthik');
    expect(item?.detail).toMatch(/^Bib 101 • \d{1,2}:\d{2}\s?[AP]M$/);
    expect(item?.canUndo).toBe(false);
    wrapper.unmount();
  });

  it('includes disabled reason for urgent participants that cannot check in', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-27T12:00:00.000Z'));

    const registrations = ref<Registration[]>([
      {
        id: 'reg-approved',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p1',
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
      {
        id: 'reg-checked-in',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p2',
        status: 'checked_in',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
        // dailyCheckIns marks this player as checked in today (2026-02-27 Chicago)
        dailyCheckIns: {
          '2026-02-27': {
            checkedInAt: new Date('2026-02-27T11:00:00.000Z'),
            source: 'admin' as const,
          },
        },
      },
    ]);

    const matches = ref<Match[]>([
      {
        id: 'm1',
        tournamentId: 't1',
        categoryId: 'cat-1',
        round: 1,
        matchNumber: 1,
        bracketPosition: { bracket: 'winners', round: 1, position: 1 },
        participant1Id: 'reg-approved',
        participant2Id: 'reg-checked-in',
        status: 'scheduled',
        plannedStartAt: new Date('2026-02-27T12:15:00.000Z'),
        scores: [],
        createdAt: new Date('2026-02-27T10:00:00.000Z'),
        updatedAt: new Date('2026-02-27T10:00:00.000Z'),
      },
    ]);

    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches,
      getParticipantName: (id) => id,
      getCategoryName: () => 'Category',
      checkInRegistration: vi.fn(async () => {}),
      undoCheckInRegistration: vi.fn(async () => {}),
      claimBib: vi.fn(async (_playerId: string, from: number) => from),
    });

    const urgentItems = workflow.urgentItems.value;
    const approved = urgentItems.find((item) => item.id === 'reg-approved');
    const checkedIn = urgentItems.find((item) => item.id === 'reg-checked-in');

    expect(approved?.canCheckIn).toBe(true);
    expect(approved?.disabledReason).toBeUndefined();
    expect(checkedIn?.canCheckIn).toBe(false);
    // Already here: a green "Checked in" chip instead of a reason and a button (item 26).
    expect(checkedIn?.disabledReason).toBeUndefined();
    expect(checkedIn?.statusLabel).toBe('Checked in');

    wrapper.unmount();
  });

  it('tracks throughput metrics for recent check-ins', async () => {
    vi.useFakeTimers();
    const startTime = new Date('2026-02-27T12:00:00.000Z');
    vi.setSystemTime(startTime);

    const registrations = ref<Registration[]>([
      {
        id: 'reg-1',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p1',
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
      {
        id: 'reg-2',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p2',
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
    ]);

    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches: ref<Match[]>([]),
      getParticipantName: (id) => id,
      getCategoryName: () => 'Category',
      checkInRegistration: vi.fn(async (registrationId: string) => {
        const registration = registrations.value.find((item) => item.id === registrationId);
        if (registration) registration.status = 'checked_in';
      }),
      undoCheckInRegistration: vi.fn(async (registrationId: string) => {
        const registration = registrations.value.find((item) => item.id === registrationId);
        if (registration) registration.status = 'approved';
      }),
      claimBib: vi.fn(async (playerId: string, from: number): Promise<number> => {
        const registration = registrations.value.find((item) => item.playerId === playerId);
        if (registration) registration.bibNumber = from;
        return from;
      }),
    });

    await workflow.checkInOne('reg-1', 101);
    vi.setSystemTime(new Date(startTime.getTime() + 90_000));
    vi.advanceTimersByTime(1000);
    await workflow.checkInOne('reg-2', 101);

    expect(workflow.throughput.value.checkInsLastFiveMinutes).toBe(2);
    expect(workflow.throughput.value.avgSecondsPerCheckIn).toBeGreaterThanOrEqual(90);
    expect(workflow.throughput.value.avgSecondsPerCheckIn).toBeLessThanOrEqual(91);

    vi.setSystemTime(new Date(startTime.getTime() + 7 * 60_000));
    vi.advanceTimersByTime(1000);
    expect(workflow.throughput.value.checkInsLastFiveMinutes).toBe(0);

    wrapper.unmount();
  });

  it('undoes the most recent check-in via undoLatest', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-27T12:00:00.000Z'));

    const registrations = ref<Registration[]>([
      {
        id: 'reg-1',
        tournamentId: 't1',
        categoryId: 'cat-1',
        participantType: 'player',
        playerId: 'p1',
        status: 'approved',
        registeredBy: 'admin-1',
        registeredAt: new Date('2026-02-27T10:00:00.000Z'),
      },
    ]);

    const undoCheckInRegistration = vi.fn(async (registrationId: string): Promise<void> => {
      const registration = registrations.value.find((item) => item.id === registrationId);
      if (registration) registration.status = 'approved';
    });

    const { wrapper, workflow } = mountWorkflowHarness({
      registrations,
      matches: ref<Match[]>([]),
      getParticipantName: () => 'Aanya Karthik',
      getCategoryName: () => "Women's Singles",
      checkInRegistration: vi.fn(async (registrationId: string): Promise<void> => {
        const registration = registrations.value.find((item) => item.id === registrationId);
        if (registration) registration.status = 'checked_in';
      }),
      undoCheckInRegistration,
      claimBib: vi.fn(async (playerId: string, from: number): Promise<number> => {
        const registration = registrations.value.find((item) => item.playerId === playerId);
        if (registration) registration.bibNumber = from;
        return from;
      }),
    });

    await workflow.checkInOne('reg-1', 101);
    await workflow.undoLatest();

    expect(undoCheckInRegistration).toHaveBeenCalledWith('reg-1');
    await expect(workflow.undoLatest()).rejects.toThrow(/No recent check-in available to undo/i);
    wrapper.unmount();
  });
});

describe('findRegistrationByTypedQuery', () => {
  const registrations = [
    { id: 'reg-1', status: 'approved' },
    { id: 'reg-2', status: 'approved' },
    { id: 'reg-3', status: 'checked_in' },
  ] as const;

  const getParticipantName = (id: string): string => {
    switch (id) {
      case 'reg-1':
        return 'Aanya Karthik';
      case 'reg-2':
        return 'Adhirai Maheshkumar';
      case 'reg-3':
        return 'Tejas Mayavanshi';
      default:
        return 'Unknown';
    }
  };

  it('matches a participant by unique full name', () => {
    expect(findRegistrationByTypedQuery('aanya karthik', registrations, getParticipantName)).toEqual({
      type: 'match',
      registrationId: 'reg-1',
    });
  });

  it('matches a participant by unique partial name', () => {
    expect(findRegistrationByTypedQuery('tejas', registrations, getParticipantName)).toEqual({
      type: 'match',
      registrationId: 'reg-3',
    });
  });

  it('returns ambiguous when multiple names match', () => {
    expect(findRegistrationByTypedQuery('a', registrations, getParticipantName)).toEqual({
      type: 'ambiguous',
      registrationIds: ['reg-1', 'reg-2', 'reg-3'],
    });
  });

  it('returns not_found when no name match exists', () => {
    expect(findRegistrationByTypedQuery('unknown person', registrations, getParticipantName)).toEqual({
      type: 'not_found',
    });
  });
});
