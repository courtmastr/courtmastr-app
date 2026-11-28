import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import VolunteerLayout from '@/components/layout/VolunteerLayout.vue';

const TOURNAMENT_ID = '01M8F0ZQX4K7R2W9B3N5C6D8EA';

const mockDeps = vi.hoisted(() => ({
  resolveSlugForTournamentId: vi.fn(),
  fetchPublicTournament: vi.fn(),
  fetchTournament: vi.fn(),
  loadVolunteerTournament: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: '01M8F0ZQX4K7R2W9B3N5C6D8EA' },
    meta: { volunteerRole: 'checkin', volunteerAccessPage: true },
  }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    currentTournament: null,
    fetchTournament: mockDeps.fetchTournament,
    loadVolunteerTournament: mockDeps.loadVolunteerTournament,
  }),
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => ({ currentSession: null, clearSession: vi.fn() }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isAuthenticated: false }),
}));

vi.mock('@/services/realtime', () => ({
  setRealtimeTokenOverride: vi.fn(),
}));

vi.mock('@/composables/useTournamentBranding', () => ({
  useTournamentBranding: () => ({ tournamentLogoUrl: { value: null } }),
}));

vi.mock('@/services/publicReadModels', () => ({
  resolveSlugForTournamentId: mockDeps.resolveSlugForTournamentId,
  fetchPublicTournament: mockDeps.fetchPublicTournament,
}));

const mountLayout = () => shallowMount(VolunteerLayout, {
  global: {
    renderStubDefaultSlot: true,
    stubs: ['v-layout', 'v-app-bar', 'v-spacer', 'v-chip', 'v-btn', 'v-main', 'router-view', 'TournamentBrandMark'],
  },
});

const titleText = (wrapper: ReturnType<typeof mountLayout>): string =>
  wrapper.find('.volunteer-app-bar__name').text();

describe('VolunteerLayout top bar before sign-in', () => {
  beforeEach(() => {
    mockDeps.resolveSlugForTournamentId.mockReset();
    mockDeps.fetchPublicTournament.mockReset();
    mockDeps.fetchTournament.mockReset();
    mockDeps.loadVolunteerTournament.mockReset();
  });

  it('shows the public tournament name, never the raw id', async () => {
    mockDeps.resolveSlugForTournamentId.mockResolvedValue('spring-open');
    mockDeps.fetchPublicTournament.mockResolvedValue({ kind: 'fresh', data: { name: 'Spring Open' }, etag: null });

    const wrapper = mountLayout();
    await flushPromises();

    expect(mockDeps.resolveSlugForTournamentId).toHaveBeenCalledWith(TOURNAMENT_ID);
    expect(mockDeps.fetchPublicTournament).toHaveBeenCalledWith('spring-open');
    expect(titleText(wrapper)).toBe('Spring Open');
    expect(wrapper.text()).not.toContain(TOURNAMENT_ID);
  });

  it('shows a neutral title when the tournament has no public page', async () => {
    mockDeps.resolveSlugForTournamentId.mockResolvedValue(null);

    const wrapper = mountLayout();
    await flushPromises();

    expect(mockDeps.fetchPublicTournament).not.toHaveBeenCalled();
    expect(titleText(wrapper)).toBe('Volunteer sign-in');
    expect(wrapper.text()).not.toContain(TOURNAMENT_ID);
  });
});
