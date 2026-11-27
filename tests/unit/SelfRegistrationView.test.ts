import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import SelfRegistrationView from '@/features/registration/views/SelfRegistrationView.vue';
import type { Category } from '@/types';

const pickerRuntime = vi.hoisted(() => ({
  callCount: 0,
  primary: {
    candidates: { value: [] as unknown[] },
    selectedCandidate: { value: null as string | null },
    isLoading: { value: false },
    error: { value: null as string | null },
    search: vi.fn(),
    selectExisting: vi.fn(),
    selectCreateNew: vi.fn(),
    reset: vi.fn(),
  },
  partner: {
    candidates: { value: [] as unknown[] },
    selectedCandidate: { value: null as string | null },
    isLoading: { value: false },
    error: { value: null as string | null },
    search: vi.fn(),
    selectExisting: vi.fn(),
    selectCreateNew: vi.fn(),
    reset: vi.fn(),
  },
}));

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
    currentUser: { id: 'user-1', role: 'player' },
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

vi.mock('@/config/featureFlags', () => ({
  PLAYER_IDENTITY_V2: true,
}));

vi.mock('@/composables/usePlayerCandidatePicker', () => ({
  usePlayerCandidatePicker: () => {
    const picker = pickerRuntime.callCount === 0 ? pickerRuntime.primary : pickerRuntime.partner;
    pickerRuntime.callCount += 1;
    return picker;
  },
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
      'PlayerCandidateSuggestions',
    ],
  },
});

interface SelfRegistrationVm {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  selectedCategories: string[];
  partnerName: string;
  partnerEmail: string;
  submitRegistration: () => Promise<void>;
}

describe('SelfRegistrationView', () => {
  beforeEach(() => {
    requireApproval = true;
    staffView = true;
    mockDeps.resolveSlugForTournamentId.mockReset().mockResolvedValue('spring-open');
    mockDeps.fetchPublicTournament.mockReset();
    pickerRuntime.callCount = 0;
    mockDeps.fetchTournament.mockReset().mockResolvedValue(undefined);
    mockDeps.addPlayer.mockReset()
      .mockResolvedValueOnce('player-1')
      .mockResolvedValueOnce('partner-1');
    mockDeps.createRegistration.mockReset().mockResolvedValue('reg-1');
    mockDeps.selfRegister.mockReset().mockResolvedValue({ id: 'reg-1' });
    mockDeps.showToast.mockReset();
    pickerRuntime.primary.candidates.value = [];
    pickerRuntime.primary.selectedCandidate.value = null;
    pickerRuntime.primary.isLoading.value = false;
    pickerRuntime.primary.error.value = null;
    pickerRuntime.primary.search.mockReset();
    pickerRuntime.primary.selectExisting.mockReset();
    pickerRuntime.primary.selectCreateNew.mockReset();
    pickerRuntime.primary.reset.mockReset();
    pickerRuntime.partner.candidates.value = [];
    pickerRuntime.partner.selectedCandidate.value = null;
    pickerRuntime.partner.isLoading.value = false;
    pickerRuntime.partner.error.value = null;
    pickerRuntime.partner.search.mockReset();
    pickerRuntime.partner.selectExisting.mockReset();
    pickerRuntime.partner.selectCreateNew.mockReset();
    pickerRuntime.partner.reset.mockReset();
  });

  it('self-registers the signed-in player for doubles with the named partner (O19)', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfRegistrationVm;

    vm.firstName = 'Alice';
    vm.lastName = 'Anderson';
    vm.email = 'alice@example.com';
    vm.phone = '555-1000';
    vm.selectedCategories = ['cat-doubles'];
    vm.partnerName = 'Bob Brown';
    vm.partnerEmail = 'bob@example.com';

    await vm.submitRegistration();

    // The caller is the primary player on the server: no client-created player records or status.
    expect(mockDeps.addPlayer).not.toHaveBeenCalled();
    expect(mockDeps.createRegistration).not.toHaveBeenCalled();
    expect(mockDeps.selfRegister).toHaveBeenCalledWith('t1', {
      categoryId: 'cat-doubles',
      partner: { firstName: 'Bob', lastName: 'Brown', email: 'bob@example.com' },
    });
    expect(mockDeps.showToast).toHaveBeenCalledWith(
      'success',
      'Registration submitted successfully!'
    );
  });

  it('self-registers singles without a partner', async () => {
    requireApproval = false;
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as SelfRegistrationVm;

    vm.firstName = 'Chris';
    vm.lastName = 'Carter';
    vm.email = 'chris@example.com';
    vm.phone = '555-2000';
    vm.selectedCategories = ['cat-singles'];
    vm.partnerName = '';
    vm.partnerEmail = '';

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
});
