import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import PlayerMergeView from '@/features/players/views/PlayerMergeView.vue';
import type { GlobalPlayer } from '@/types';

const mockPlayers: GlobalPlayer[] = [
  {
    id: 'player-source',
    firstName: 'Alex',
    lastName: 'Source',
    email: 'alex@example.com',
    emailNormalized: 'alex@example.com',
    phone: '555-1111',
    skillLevel: 5,
    userId: null,
    isActive: true,
    isVerified: false,
    identityStatus: 'active',
    mergedIntoPlayerId: null,
    createdAt: new Date('2026-04-02T12:00:00.000Z'),
    updatedAt: new Date('2026-04-02T12:00:00.000Z'),
    stats: {
      overall: { wins: 0, losses: 0, gamesPlayed: 0, tournamentsPlayed: 0 },
    },
  },
  {
    id: 'player-target',
    firstName: 'Taylor',
    lastName: 'Target',
    email: 'taylor@example.com',
    emailNormalized: 'taylor@example.com',
    phone: '555-2222',
    skillLevel: 6,
    userId: null,
    isActive: true,
    isVerified: true,
    identityStatus: 'active',
    mergedIntoPlayerId: null,
    createdAt: new Date('2026-04-02T12:00:00.000Z'),
    updatedAt: new Date('2026-04-02T12:00:00.000Z'),
    stats: {
      overall: { wins: 4, losses: 1, gamesPlayed: 10, tournamentsPlayed: 2 },
    },
  },
];

const mockDeps = vi.hoisted(() => {
  const fetchPlayers = vi.fn();
  const fetchOrgPlayers = vi.fn();
  const auth = {
    currentUser: { id: 'admin-1', activeOrgId: null as string | null },
    orgMemberships: [] as { orgId: string }[],
    isSuperAdmin: true,
  };
  const showToast = vi.fn();
  const routerPush = vi.fn();
  const routerBack = vi.fn();
  const requestMerge = vi.fn();
  const reviewRequest = vi.fn();
  const executeRequest = vi.fn();

  return {
    fetchPlayers,
    fetchOrgPlayers,
    auth,
    showToast,
    routerPush,
    routerBack,
    requestMerge,
    reviewRequest,
    executeRequest,
  };
});

vi.mock('@/config/featureFlags', () => ({
  PLAYER_IDENTITY_V2: true,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: {},
    query: {},
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
    back: mockDeps.routerBack,
  }),
}));

vi.mock('@/stores/players', () => ({
  usePlayersStore: () => ({
    players: mockPlayers,
    fetchPlayers: mockDeps.fetchPlayers,
    fetchOrgPlayers: mockDeps.fetchOrgPlayers,
    error: null,
  }),
}));

vi.mock('@/stores/organizations', () => ({
  useOrganizationsStore: () => ({ currentOrg: null }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => mockDeps.auth,
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

vi.mock('@/stores/mergeRequests', () => ({
  useMergeRequestsStore: () => ({
    requestMerge: mockDeps.requestMerge,
    reviewRequest: mockDeps.reviewRequest,
    executeRequest: mockDeps.executeRequest,
  }),
}));

const mountView = () => shallowMount(PlayerMergeView, {
  global: {
    stubs: [
      'v-container',
      'v-row',
      'v-col',
      'v-card',
      'v-card-title',
      'v-card-text',
      'v-card-actions',
      'v-btn',
      'v-autocomplete',
      'v-alert',
      'v-dialog',
      'v-spacer',
    ],
  },
});

interface PlayerMergeVm {
  sourcePlayerId: string | null;
  targetPlayerId: string | null;
  isConfirming: boolean;
  executeMerge: () => Promise<void>;
}

describe('PlayerMergeView', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockDeps.fetchPlayers.mockReset().mockResolvedValue(undefined);
    mockDeps.fetchOrgPlayers.mockReset().mockResolvedValue(undefined);
    mockDeps.auth.currentUser.activeOrgId = null;
    mockDeps.showToast.mockReset();
    mockDeps.routerPush.mockReset().mockResolvedValue(undefined);
    mockDeps.routerBack.mockReset();
    mockDeps.auth.isSuperAdmin = true;
    mockDeps.requestMerge.mockReset().mockResolvedValue('mr-1');
    mockDeps.reviewRequest.mockReset().mockResolvedValue(undefined);
    mockDeps.executeRequest.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads players on mount', () => {
    mountView();

    expect(mockDeps.fetchPlayers).toHaveBeenCalledOnce();
  });

  it('lists the org roster when an org is in scope (GET /players needs a search term)', () => {
    mockDeps.auth.currentUser.activeOrgId = 'org-1';
    mountView();

    expect(mockDeps.fetchOrgPlayers).toHaveBeenCalledWith('org-1');
    expect(mockDeps.fetchPlayers).not.toHaveBeenCalled();
  });

  it('creates, approves and executes a merge request for a platform admin, then navigates back', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as PlayerMergeVm;

    vm.sourcePlayerId = 'player-source';
    vm.targetPlayerId = 'player-target';
    await vm.executeMerge();

    expect(mockDeps.requestMerge).toHaveBeenCalledWith(expect.objectContaining({
      sourcePlayerId: 'player-source',
      targetPlayerId: 'player-target',
    }));
    expect(mockDeps.reviewRequest).toHaveBeenCalledWith('mr-1', 'approved');
    expect(mockDeps.executeRequest).toHaveBeenCalledWith('mr-1');
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Players merged successfully');
    expect(mockDeps.routerPush).toHaveBeenCalledWith({ name: 'players-list' });
  });

  it('only requests the merge for org staff, leaving approval to a platform admin', async () => {
    mockDeps.auth.isSuperAdmin = false;

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as PlayerMergeVm;

    vm.sourcePlayerId = 'player-source';
    vm.targetPlayerId = 'player-target';
    await vm.executeMerge();

    expect(mockDeps.requestMerge).toHaveBeenCalledOnce();
    expect(mockDeps.reviewRequest).not.toHaveBeenCalled();
    expect(mockDeps.executeRequest).not.toHaveBeenCalled();
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Merge requested. A platform admin will review it.');
  });

  it('stays on the page without a success toast when merge execution fails (the store toasts the reason)', async () => {
    mockDeps.executeRequest.mockRejectedValueOnce(new Error('permission denied'));

    const wrapper = mountView();
    const vm = wrapper.vm as unknown as PlayerMergeVm;

    vm.sourcePlayerId = 'player-source';
    vm.targetPlayerId = 'player-target';
    await vm.executeMerge();

    expect(mockDeps.showToast).not.toHaveBeenCalledWith('success', expect.anything());
    expect(mockDeps.routerPush).not.toHaveBeenCalled();
  });
});
