import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Match } from '@/types';
import { usePublicTournamentStore } from '@/stores/publicTournament';
import PublicBracketView from '@/features/public/views/PublicBracketView.vue';
import PublicScheduleView from '@/features/public/views/PublicScheduleView.vue';
import PublicScoringView from '@/features/public/views/PublicScoringView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: {},
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
    replace: mockDeps.routerReplace,
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

vi.mock('@/composables/usePwaInstallPrompt', () => ({
  usePwaInstallPrompt: () => ({
    canInstall: { value: false },
    installApp: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const commonStubs = [
  'v-container',
  'v-row',
  'v-col',
  'v-card',
  'v-card-item',
  'v-card-title',
  'v-card-subtitle',
  'v-card-text',
  'v-card-actions',
  'v-btn',
  'v-icon',
  'v-chip',
  'v-chip-group',
  'v-select',
  'v-skeleton-loader',
  'v-alert',
  'v-tooltip',
  'v-list',
  'v-list-item',
  'v-list-item-title',
  'v-list-item-subtitle',
  'v-avatar',
  'v-text-field',
  'v-switch',
  'v-divider',
  'v-spacer',
  'PoolsTab',
  'BracketTab',
  'TournamentPublicShell',
];

const readArray = <T>(value: T[] | { value: T[] }): T[] => (Array.isArray(value) ? value : value.value);

describe('public views integration', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.schedule = {
      tournamentId: 't1',
      nextCursor: null,
      items: [makePublicMatch({ id: 'm-published', time: '2026-02-27T11:00:00.000Z' })],
    };
    publicFixtures.courts = [{
      id: 'court-1',
      name: 'Court 1',
      status: 'available',
      currentMatch: makePublicMatch({ id: 'm-ready', courtId: 'court-1', court: 'Court 1' }),
      nextMatch: null,
    }];
    mockDeps.routerPush.mockReset();
    mockDeps.routerReplace.mockReset();
  });

  it('opens one public store for all public views and polls only the read models they show', async () => {
    const bracket = shallowMount(PublicBracketView, { global: { stubs: commonStubs } });
    const schedule = shallowMount(PublicScheduleView, { global: { stubs: commonStubs } });
    const scoring = shallowMount(PublicScoringView, { global: { stubs: commonStubs } });

    await flushPromises();

    expect(publicReadModelsModule.resolveSlugForTournamentId).toHaveBeenCalledWith('t1');
    expect(publicReadModelsModule.fetchPublicTournament).toHaveBeenCalledWith('spring-open', null);
    expect(publicReadModelsModule.fetchPublicBracket).toHaveBeenCalledWith('spring-open', 'cat-1', null, null);
    expect(publicReadModelsModule.fetchPublicSchedule).toHaveBeenCalledWith('spring-open', null);
    expect(publicReadModelsModule.fetchPublicLive).toHaveBeenCalledWith('spring-open', null);
    expect(publicReadModelsModule.fetchPublicCourts).toHaveBeenCalledWith('spring-open', null);

    const scheduleVm = schedule.vm as unknown as {
      hasPublishedSchedule: boolean | { value: boolean };
    };
    const hasPublished =
      typeof scheduleVm.hasPublishedSchedule === 'boolean'
        ? scheduleVm.hasPublishedSchedule
        : scheduleVm.hasPublishedSchedule.value;
    expect(hasPublished).toBe(true);

    const scoringVm = scoring.vm as unknown as {
      scorableMatches: Match[] | { value: Match[] };
    };
    expect(readArray(scoringVm.scorableMatches).map((m) => m.id)).toEqual(['m-ready']);

    bracket.unmount();
    schedule.unmount();
    scoring.unmount();
  });

  it('R-06: a slug page reads the slug directly and never asks the id alias', async () => {
    publicReadModelsModule.resolveSlugForTournamentId.mockClear();
    const store = usePublicTournamentStore();
    await expect(store.open('spring-open')).resolves.toBe(true);
    expect(publicReadModelsModule.resolveSlugForTournamentId).not.toHaveBeenCalled();
    store.close();

    // A slug-shaped legacy id that names no tournament still resolves through the alias.
    setActivePinia(createPinia());
    const again = usePublicTournamentStore();
    await expect(again.open('t1')).resolves.toBe(true);
    expect(publicReadModelsModule.resolveSlugForTournamentId).toHaveBeenCalledWith('t1');
    expect(again.slug).toBe('spring-open');
    again.close();
  });

  it('shows the public pool or level label as the scope in public schedule and scoring views', async () => {
    const levelMatch = makePublicMatch({
      id: 'm-level',
      time: '2026-02-27T11:00:00.000Z',
      poolLabel: 'Advanced',
      courtId: 'court-1',
      court: 'Court 1',
    });
    publicFixtures.schedule = { tournamentId: 't1', nextCursor: null, items: [levelMatch] };
    publicFixtures.courts = [{ id: 'court-1', name: 'Court 1', status: 'available', currentMatch: levelMatch, nextMatch: null }];

    const schedule = shallowMount(PublicScheduleView, { global: { stubs: commonStubs } });
    const scoring = shallowMount(PublicScoringView, { global: { stubs: commonStubs } });

    await flushPromises();

    const scheduleVm = schedule.vm as unknown as {
      filteredScheduleItems: Array<{ scopeLabel: string | null }> | { value: Array<{ scopeLabel: string | null }> };
      availableScopes: Array<{ title: string; value: string }> | { value: Array<{ title: string; value: string }> };
    };

    expect(readArray(scheduleVm.filteredScheduleItems)[0]?.scopeLabel).toBe('Advanced');
    expect(readArray(scheduleVm.availableScopes)).toContainEqual({
      title: 'Advanced',
      value: 'pool:cat-1:Advanced',
    });

    const scoringVm = scoring.vm as unknown as {
      scorableMatches: Match[] | { value: Match[] };
      getMatchScopeLabel: (match: Match) => string | null;
    };
    expect(scoringVm.getMatchScopeLabel(readArray(scoringVm.scorableMatches)[0])).toBe('Advanced');

    schedule.unmount();
    scoring.unmount();
  });
});
