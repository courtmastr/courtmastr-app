import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import SelfRegistrationView from '@/features/registration/views/SelfRegistrationView.vue';
import { ApiError } from '@/services/api';
import type { Category } from '@/types';

const mockDeps = vi.hoisted(() => ({
  fetchTournament: vi.fn(),
  addPlayer: vi.fn(),
  createRegistration: vi.fn(),
  selfRegister: vi.fn(),
  showToast: vi.fn(),
  resolveSlugForTournamentId: vi.fn(),
  fetchPublicTournament: vi.fn(),
}));

/** false: the caller has no staff view of the tournament (a player), so the store holds no tournament. */
let staffView = true;

const baseCategories: Category[] = [
  {
    id: 'cat-singles',
    tournamentId: 't1',
    name: "Men's Singles",
    type: 'singles',
    gender: 'men',
    ageGroup: 'open',
    format: 'single_elimination',
    seedingEnabled: true,
    status: 'registration',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  },
  {
    id: 'cat-doubles',
    tournamentId: 't1',
    name: "Men's Doubles",
    type: 'doubles',
    gender: 'men',
    ageGroup: 'open',
    format: 'single_elimination',
    seedingEnabled: true,
    status: 'registration',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  },
];

const makeTournamentStore = (requireApproval: boolean) => ({
  currentTournament: !staffView ? null : {
    id: 't1',
    name: 'Spring Open',
    status: 'registration',
    settings: {
      allowSelfRegistration: true,
      requireApproval,
      minRestTimeMinutes: 15,
      matchDurationMinutes: 30,
      gamesPerMatch: 3,
      pointsToWin: 21,
      mustWinBy: 2,
      maxPoints: 30,
    },
    startDate: new Date('2026-04-12T00:00:00.000Z'),
    endDate: new Date('2026-04-13T00:00:00.000Z'),
  },
  categories: baseCategories,
  fetchTournament: mockDeps.fetchTournament,
});

let requireApproval = true;

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
  }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => makeTournamentStore(requireApproval),
}));

vi.mock('@/services/publicReadModels', () => ({
  resolveSlugForTournamentId: mockDeps.resolveSlugForTournamentId,
  fetchPublicTournament: mockDeps.fetchPublicTournament,
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => ({
    addPlayer: mockDeps.addPlayer,
    createRegistration: mockDeps.createRegistration,
    selfRegister: mockDeps.selfRegister,
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { id: 'user-1', role: 'player', displayName: 'Alice Anderson', email: 'alice@example.com' },
    isSuperAdmin: false,
    tournamentRole: () => null,
    orgMemberships: [],
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

vi.mock('@/composables/useAsyncOperation', () => ({
  useAsyncOperation: () => ({
    loading: { value: false },
    execute: async <T>(operation: () => Promise<T>): Promise<T> => operation(),
  }),
}));

const mountView = () => shallowMount(SelfRegistrationView, {
  global: {
    stubs: [
      'v-container',
      'v-row',
      'v-col',
      'v-card',
      'v-card-title',
      'v-card-subtitle',
      'v-card-text',
      'v-btn',
      'v-icon',
      'v-alert',
      'v-progress-circular',
      'v-form',
      'v-text-field',
      'v-checkbox',
      'v-divider',
    ],
  },
});

interface SelfRegistrationVm {
  firstName: string;
  lastName: string;
  email: string;
  selectedCategories: string[];
  partnerFor: (categoryId: string) => { name: string; email: string };
  submitRegistration: () => Promise<void>;
  categoryError: string;
  partnerError: (categoryId: string) => string;
  submittedEventNames: string[];
}

describe('SelfRegistrationView', () => {
  beforeEach(() => {
    requireApproval = true;
    staffView = true;
    mockDeps.resolveSlugForTournamentId.mockReset().mockResolvedValue('spring-open');
    mockDeps.fetchPublicTournament.mockReset();
    mockDeps.fetchTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.addPlayer.mockReset()
      .mockResolvedValueOnce('player-1')
      .mockResolvedValueOnce('partner-1');
    mockDeps.createRegistration.mockReset().mockResolvedValue('reg-1');
    mockDeps.selfRegister.mockReset().mockResolvedValue({ id: 'reg-1' });
    mockDeps.showToast.mockReset();
  });

  it('self-registers the signed-in player for doubles with the named partner (O19)', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfRegistrationVm;

    // Prefilled from the account (#298): read-only, the server takes them from the profile.
    expect(vm.firstName).toBe('Alice');
    expect(vm.lastName).toBe('Anderson');
    expect(vm.email).toBe('alice@example.com');
    vm.selectedCategories = ['cat-doubles'];
    vm.partnerFor('cat-doubles').name = 'Bob Brown';
    vm.partnerFor('cat-doubles').email = 'bob@example.com';

    await vm.submitRegistration();

    // The caller is the primary player on the server: no client-created player records or status.
    expect(mockDeps.addPlayer).not.toHaveBeenCalled();
    expect(mockDeps.createRegistration).not.toHaveBeenCalled();
    expect(mockDeps.selfRegister).toHaveBeenCalledWith('t1', {
      categoryId: 'cat-doubles',
      partner: { firstName: 'Bob', lastName: 'Brown', email: 'bob@example.com' },
    });
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Entry sent.');
    expect(vm.submittedEventNames).toEqual(["Men's Doubles"]);
  });

  it('shows field errors and sends nothing when no event or no partner is given', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfRegistrationVm;

    await vm.submitRegistration();
    expect(vm.categoryError).toBe('Choose at least one event.');

    vm.selectedCategories = ['cat-doubles'];
    await vm.submitRegistration();
    expect(vm.partnerError('cat-doubles')).toBe("Enter your partner's name.");
    expect(mockDeps.selfRegister).not.toHaveBeenCalled();
  });

  it('keeps a separate partner for each doubles event', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfRegistrationVm;
    vm.partnerFor('cat-doubles').name = 'Bob Brown';
    expect(vm.partnerFor('cat-other').name).toBe('');
  });

  it('self-registers singles without a partner', async () => {
    requireApproval = false;
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfRegistrationVm;

    vm.selectedCategories = ['cat-singles'];

    await vm.submitRegistration();

    expect(mockDeps.selfRegister).toHaveBeenCalledTimes(1);
    expect(mockDeps.selfRegister).toHaveBeenCalledWith('t1', { categoryId: 'cat-singles', partner: undefined });
  });

  it('opens the form from the public read model when the player has no staff view of the tournament', async () => {
    staffView = false;
    mockDeps.fetchTournament.mockReset().mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    mockDeps.fetchPublicTournament.mockResolvedValue({
      kind: 'fresh',
      etag: null,
      data: {
        id: 't1',
        slug: 'spring-open',
        name: 'Spring Open',
        status: 'registration',
        startDate: '2026-04-12T00:00:00.000Z',
        endDate: '2026-04-13T00:00:00.000Z',
        categories: [{ id: 'cat-public', name: 'Open Singles', type: 'singles' }],
      },
    });
    mockDeps.selfRegister.mockReset().mockResolvedValue({ id: 'reg-9', status: 'pending' });
    const wrapper = mountView();
    await flushPromises();

    expect(mockDeps.resolveSlugForTournamentId).toHaveBeenCalledWith('t1');
    expect(mockDeps.fetchPublicTournament).toHaveBeenCalledWith('spring-open');
    const vm = wrapper.vm as unknown as SelfRegistrationVm & {
      pendingApproval: boolean;
      isRegistrationOpen: boolean;
      categories: Array<{ id: string; name: string }>;
    };
    expect(vm.isRegistrationOpen).toBe(true);
    expect(vm.categories.map((c) => c.name)).toEqual(['Open Singles']);
    vm.selectedCategories = ['cat-public'];
    await vm.submitRegistration();
    expect(mockDeps.selfRegister).toHaveBeenCalledWith('t1', { categoryId: 'cat-public', partner: undefined });
    expect(vm.pendingApproval).toBe(true);
  });

  it('Item 22: a 422 PARTNER_REQUIRED shows the partner fields with a field error, and the retry sends the partner', async () => {
    staffView = false;
    mockDeps.fetchTournament.mockReset().mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    mockDeps.fetchPublicTournament.mockResolvedValue({
      kind: 'fresh',
      etag: null,
      data: {
        id: 't1',
        slug: 'spring-open',
        name: 'Spring Open',
        status: 'registration',
        startDate: '2026-04-12T00:00:00.000Z',
        endDate: '2026-04-13T00:00:00.000Z',
        // No type on the read model: the form cannot tell this is a pairs event until the server says so.
        categories: [{ id: 'cat-singles-pub', name: 'Open Singles', type: 'singles' }, { id: 'cat-xd', name: 'Mixed Doubles' }],
      },
    });
    mockDeps.selfRegister
      .mockReset()
      .mockResolvedValueOnce({ id: 'reg-1', status: 'approved' })
      .mockRejectedValueOnce(new ApiError(422, { status: 422, code: 'PARTNER_REQUIRED', detail: 'This category needs a partner.' }))
      .mockResolvedValueOnce({ id: 'reg-2', status: 'approved' });
    const wrapper = mountView();
    await flushPromises();
    const vm = wrapper.vm as unknown as SelfRegistrationVm & { isDoublesCategory: (c: { id: string; name: string }) => boolean; submitted: boolean };

    vm.selectedCategories = ['cat-singles-pub', 'cat-xd'];
    await expect(vm.submitRegistration()).resolves.toBeUndefined();
    expect(vm.isDoublesCategory({ id: 'cat-xd', name: 'Mixed Doubles' })).toBe(true);
    expect(vm.partnerError('cat-xd')).toBe("Mixed Doubles is for pairs. Enter your partner's name.");
    expect(mockDeps.showToast).toHaveBeenCalledWith('error', 'Add your partner for Mixed Doubles, then send your entry again.');
    expect(vm.submitted).toBe(false);

    vm.partnerFor('cat-xd').name = 'Bea Lim';
    await vm.submitRegistration();
    // The singles entry already went through: it is not sent a second time.
    expect(mockDeps.selfRegister).toHaveBeenCalledTimes(3);
    expect(mockDeps.selfRegister).toHaveBeenLastCalledWith('t1', { categoryId: 'cat-xd', partner: { firstName: 'Bea', lastName: 'Lim', email: undefined } });
    expect(vm.submitted).toBe(true);
    expect(vm.submittedEventNames).toEqual(['Open Singles', 'Mixed Doubles']);
  });
});
