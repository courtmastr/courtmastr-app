import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { shallowMount } from '@vue/test-utils';
import PlayersListView from '@/features/players/views/PlayersListView.vue';
import type { GlobalPlayer } from '@/types';

const routerPush = vi.fn();
const runtime = vi.hoisted(() => ({ isSuperAdmin: false }));
const fetchPlayersOfOrgs = vi.fn().mockResolvedValue(undefined);

const mockOrgIds: Record<string, string[]> = { p1: ['org-1'], p2: ['org-2'] };
const mockPlayers: GlobalPlayer[] = [
  {
    id: 'p1',
    firstName: 'Alex',
    lastName: 'Able',
    email: 'alex@example.com',
    emailNormalized: 'alex@example.com',
    phone: '555-1001',
    skillLevel: 5,
    userId: null,
    isActive: true,
    isVerified: true,
    identityStatus: 'active',
    mergedIntoPlayerId: null,
    createdAt: new Date('2026-04-02T00:00:00.000Z'),
    updatedAt: new Date('2026-04-02T00:00:00.000Z'),
    stats: { overall: { wins: 4, losses: 1, gamesPlayed: 8, tournamentsPlayed: 2 } },
  },
  {
    id: 'p2',
    firstName: 'Morgan',
    lastName: 'Merged',
    email: 'morgan@example.com',
    emailNormalized: 'morgan@example.com',
    phone: '555-1002',
    skillLevel: 4,
    userId: null,
    isActive: false,
    isVerified: false,
    identityStatus: 'merged',
    mergedIntoPlayerId: 'p1',
    createdAt: new Date('2026-04-02T00:00:00.000Z'),
    updatedAt: new Date('2026-04-02T00:00:00.000Z'),
    stats: { overall: { wins: 1, losses: 3, gamesPlayed: 6, tournamentsPlayed: 2 } },
  },
];

vi.mock('@/config/featureFlags', () => ({
  PLAYER_IDENTITY_V2: true,
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: routerPush,
  }),
}));

vi.mock('@/stores/players', () => ({
  usePlayersStore: () => ({
    players: mockPlayers,
    playerOrgIds: mockOrgIds,
    fetchPlayersOfOrgs,
    fetchPlayers: vi.fn().mockResolvedValue(undefined),
    fetchOrgPlayers: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/stores/organizations', () => ({
  useOrganizationsStore: () => ({
    fetchOrgTournaments: vi.fn().mockResolvedValue(undefined),
    orgTournaments: [],
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { id: 'admin-1', role: 'admin', activeOrgId: null },
    orgMemberships: [],
    isAdmin: true,
    get isSuperAdmin() {
      return runtime.isSuperAdmin;
    },
  }),
}));

vi.mock('@/stores/superAdmin', () => ({
  useSuperAdminStore: () => ({
    allOrgs: [{ id: 'org-1', name: 'Summit Badminton Club' }, { id: 'org-2', name: 'Lakeside Club' }],
    fetchAllOrgs: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/composables/useAsyncOperation', () => ({
  useAsyncOperation: () => ({
    execute: (fn: () => Promise<void>) => fn(),
    loading: false,
  }),
}));

const pageHeaderStub = defineComponent({ template: '<div><slot name="actions" /></div>' });

describe('PlayersListView', () => {
  beforeEach(() => {
    routerPush.mockReset().mockResolvedValue(undefined);
    runtime.isSuperAdmin = false;
    fetchPlayersOfOrgs.mockClear();
  });

  it('shows platform admins every club roster with the club on each row and a club filter (T-32)', async () => {
    runtime.isSuperAdmin = true;
    const passthroughStub = defineComponent({ template: '<div v-bind="$attrs"><slot /></div>' });
    const wrapper = shallowMount(PlayersListView, {
      global: {
        stubs: {
          'v-container': passthroughStub,
          'v-text-field': passthroughStub,
          'v-select': passthroughStub,
          'v-progress-circular': passthroughStub,
          'v-icon': passthroughStub,
          'v-chip': passthroughStub,
          'v-btn': passthroughStub,
        },
      },
    });
    await Promise.resolve();

    expect(fetchPlayersOfOrgs).toHaveBeenCalledWith(['org-1', 'org-2']);
    expect(wrapper.find('[data-testid="players-club-filter"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid="player-club"]').map((n) => n.text())).toEqual(['Summit Badminton Club', 'Lakeside Club']);
    expect(wrapper.text()).toContain('80% win rate');
    // Lists carry no contact data (SEC-09), so there is no Contact column to sit empty.
    expect(wrapper.text()).not.toContain('Contact');

    (wrapper.vm as unknown as { clubFilter: string }).clubFilter = 'org-2';
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('[data-testid="player-list-card"]')).toHaveLength(1);
  });

  it('shows a single top-level merge action and merged-player status details', async () => {
    const passthroughStub = defineComponent({
      template: '<div v-bind="$attrs"><slot /></div>',
    });
    const buttonStub = defineComponent({
      template: '<button v-bind="$attrs"><slot /></button>',
    });

    const wrapper = shallowMount(PlayersListView, {
      global: {
        stubs: {
          'v-container': passthroughStub,
          'v-text-field': passthroughStub,
          'v-progress-circular': passthroughStub,
          'v-icon': passthroughStub,
          'v-chip': passthroughStub,
          'v-btn': buttonStub,
          PageHeader: pageHeaderStub,
        },
      },
    });

    expect(wrapper.find('[data-testid="players-page-merge-link"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('Skill level 5');
    expect(wrapper.text()).toContain('Merged into: p1');
    expect(wrapper.text()).toContain('Merged');

    await wrapper.find('[data-testid="players-page-merge-link"]').trigger('click');

    expect(routerPush).toHaveBeenCalledWith({ name: 'player-merge' });
  });

  it('makes player rows keyboard-operable links', async () => {
    const passthroughStub = defineComponent({
      template: '<div v-bind="$attrs"><slot /></div>',
    });
    const buttonStub = defineComponent({
      template: '<button v-bind="$attrs"><slot /></button>',
    });

    const wrapper = shallowMount(PlayersListView, {
      global: {
        stubs: {
          'v-container': passthroughStub,
          'v-text-field': passthroughStub,
          'v-progress-circular': passthroughStub,
          'v-icon': passthroughStub,
          'v-chip': passthroughStub,
          'v-btn': buttonStub,
        },
      },
    });

    const row = wrapper.find('[data-testid="player-list-card"]');
    expect(row.attributes('role')).toBe('link');
    expect(row.attributes('tabindex')).toBe('0');

    await row.trigger('keydown.enter');

    expect(routerPush).toHaveBeenCalledWith(expect.objectContaining({ name: 'player-profile' }));
  });

  it('counts possible duplicates by shared name and shows a second line to tell them apart (spec 06 6b)', async () => {
    const twin: GlobalPlayer = { ...mockPlayers[0], id: 'p3', email: 'alex.two@example.com', emailNormalized: 'alex.two@example.com', isVerified: false };
    mockPlayers.push(twin);
    try {
      const passthroughStub = defineComponent({ template: '<div v-bind="$attrs"><slot /></div>' });
      const buttonStub = defineComponent({ template: '<button v-bind="$attrs"><slot /></button>' });
      const wrapper = shallowMount(PlayersListView, {
        global: { stubs: { 'v-container': passthroughStub, 'v-text-field': passthroughStub, 'v-progress-circular': passthroughStub, 'v-icon': passthroughStub, 'v-chip': buttonStub, 'v-btn': buttonStub, 'v-card': passthroughStub, 'v-table': passthroughStub, PageHeader: pageHeaderStub } },
      });
      const chip = wrapper.get('[data-testid="players-duplicates-chip"]');
      expect(chip.text()).toContain('Possible duplicates (2)');
      expect(wrapper.findAll('[data-testid="player-tell-apart"]').map((n) => n.text())).toEqual(['alex@example.com', 'alex.two@example.com']);
      await chip.trigger('click');
      expect(routerPush).toHaveBeenCalledWith({ name: 'player-merge' });
    } finally {
      mockPlayers.pop();
    }
  });

  it('does not repeat the club as the tell-apart line for a platform admin (#303)', async () => {
    runtime.isSuperAdmin = true;
    const twin: GlobalPlayer = { ...mockPlayers[0], id: 'p3', email: undefined, emailNormalized: undefined, isVerified: false };
    mockPlayers.push(twin);
    mockOrgIds.p3 = ['org-1'];
    try {
      const passthroughStub = defineComponent({ template: '<div v-bind="$attrs"><slot /></div>' });
      const wrapper = shallowMount(PlayersListView, {
        global: { stubs: { 'v-container': passthroughStub, 'v-text-field': passthroughStub, 'v-select': passthroughStub, 'v-progress-circular': passthroughStub, 'v-icon': passthroughStub, 'v-chip': passthroughStub, 'v-btn': passthroughStub, 'v-card': passthroughStub, 'v-table': passthroughStub, PageHeader: pageHeaderStub } },
      });
      await Promise.resolve();
      expect(wrapper.findAll('[data-testid="player-tell-apart"]').map((n) => n.text())).toEqual(['alex@example.com']);
      const rows = wrapper.findAll('[data-testid="player-list-card"]').map((r) => r.text().match(/Summit Badminton Club/g)?.length ?? 0);
      expect(rows.filter((n) => n > 0)).toEqual([1, 1]);
    } finally {
      mockPlayers.pop();
      delete mockOrgIds.p3;
    }
  });
});
