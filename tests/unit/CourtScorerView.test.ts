import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import CourtScorerView from '@/features/scoring/views/CourtScorerView.vue';

const routeState = vi.hoisted(() => ({
  params: {
    tournamentId: 't1',
    courtId: 'court-1',
    matchId: undefined as string | undefined,
  },
  query: {} as Record<string, unknown>,
}));

interface ChannelHandlers {
  onEvents: (events: Array<Record<string, unknown>>) => void;
  onResync?: () => void;
}

const mockDeps = vi.hoisted(() => ({
  routerReplace: vi.fn(),
  getCourt: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  handlers: null as ChannelHandlers | null,
}));

vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({
    replace: mockDeps.routerReplace,
  }),
}));

vi.mock('@/stores/matchApiSupport', () => ({
  authHeadersFor: () => ({}),
}));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: { GET: (...args: unknown[]) => mockDeps.getCourt(...args) },
  call: async (request: Promise<unknown>) => request,
  isApiError: (value: unknown) => typeof value === 'object' && value !== null && 'status' in value,
}));

vi.mock('@/services/realtime', () => ({
  tournamentChannel: (id: string) => `tournament/${id}`,
  getRealtimeClient: () => ({ subscribe: mockDeps.subscribe }),
}));

const apiCourt = (currentMatchId: string | null): Record<string, unknown> => ({
  id: 'court-1',
  tournamentId: 't1',
  name: 'Court 1',
  number: 1,
  status: currentMatchId ? 'in_use' : 'available',
  currentMatchId,
  createdAt: '2026-04-18T09:00:00.000Z',
  updatedAt: '2026-04-18T10:00:00.000Z',
});

const mountView = () => shallowMount(CourtScorerView, {
  global: {
    stubs: [
      'v-icon',
      'v-progress-circular',
    ],
  },
});

describe('CourtScorerView', () => {
  beforeEach(() => {
    routeState.params = { tournamentId: 't1', courtId: 'court-1', matchId: undefined };
    routeState.query = {};
    mockDeps.routerReplace.mockReset().mockImplementation(async (location: Record<string, unknown>) => {
      routeState.params = {
        ...routeState.params,
        ...(location.params as Record<string, string | undefined> | undefined),
      };
    });
    mockDeps.getCourt.mockReset().mockResolvedValue(apiCourt('m1'));
    mockDeps.unsubscribe.mockReset();
    mockDeps.handlers = null;
    mockDeps.subscribe.mockReset().mockImplementation((_channel: string, handlers: ChannelHandlers) => {
      mockDeps.handlers = handlers;
      return mockDeps.unsubscribe;
    });
  });

  it('puts the court’s current match id in the route (ids are opaque, no category or level query)', async () => {
    mountView();
    await flushPromises();

    expect(mockDeps.getCourt).toHaveBeenCalledWith('/tournaments/{tournamentId}/courts/{courtId}', expect.objectContaining({
      params: { path: { tournamentId: 't1', courtId: 'court-1' } },
    }));
    expect(mockDeps.routerReplace).toHaveBeenCalledWith({
      name: 'volunteer-court-scorer',
      params: { tournamentId: 't1', courtId: 'court-1', matchId: 'm1' },
    });
    expect(mockDeps.subscribe).toHaveBeenCalledWith('tournament/t1', expect.any(Object));
  });

  it('follows court updates from the tournament channel', async () => {
    mockDeps.getCourt.mockResolvedValue(apiCourt(null));
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.text()).toContain('Waiting for match assignment');

    mockDeps.handlers?.onEvents([
      { type: 'courtUpdated', courtId: 'court-2', court: apiCourt('other') },
      { type: 'courtUpdated', courtId: 'court-1', court: apiCourt('m2') },
    ]);
    await flushPromises();

    expect(mockDeps.routerReplace).toHaveBeenCalledWith({
      name: 'volunteer-court-scorer',
      params: { tournamentId: 't1', courtId: 'court-1', matchId: 'm2' },
    });
  });

  it('shows not found when the court does not exist', async () => {
    mockDeps.getCourt.mockRejectedValue({ status: 404 });
    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.text()).toContain('Court not found');
    expect(mockDeps.subscribe).not.toHaveBeenCalled();
  });

  it('unsubscribes on unmount', async () => {
    const wrapper = mountView();
    await flushPromises();
    wrapper.unmount();
    expect(mockDeps.unsubscribe).toHaveBeenCalled();
  });
});
