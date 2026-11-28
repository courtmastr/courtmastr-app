import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { GameScore, Match } from '@/types';
import OverlayCourtView from '@/features/overlay/views/OverlayCourtView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';
import type { PublicMatch } from '@/services/publicReadModels';

const runtime = {
  routeParams: { tournamentId: 't1', courtId: 'court-1' } as Record<string, string>,
};

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: runtime.routeParams,
    query: {},
    path: '/overlay/t1/court/court-1',
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

const makeCourt = (id: string, currentMatch: PublicMatch | null = null, nextMatch: PublicMatch | null = null) => ({
  id,
  name: id.replace('court-', 'Court '),
  status: 'available' as const,
  currentMatch,
  nextMatch,
});

const unwrap = <T>(value: T | { value: T }): T => {
  if (value && typeof value === 'object' && 'value' in value) {
    return (value as { value: T }).value;
  }
  return value as T;
};

const mountView = () => mount(OverlayCourtView);

describe('OverlayCourtView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.routeParams = { tournamentId: 't1', courtId: 'court-1' };
    publicFixtures.tournament = makePublicTournament();
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.courts = [makeCourt('court-1')];
  });

  it('prioritizes live over ready state for a court tile', async () => {
    publicFixtures.courts = [makeCourt(
      'court-1',
      makePublicMatch({
        id: 'live-match',
        status: 'in_progress',
        games: [{ gameNumber: 1, score1: 11, score2: 8, isComplete: false }],
      }),
      makePublicMatch({ id: 'ready-match' }),
    )];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      tileState: 'live' | 'ready' | 'idle' | { value: 'live' | 'ready' | 'idle' };
      displayMatch: Match | null | { value: Match | null };
      currentGame: GameScore | { value: GameScore };
      participant1Name: string | { value: string };
    };
    const displayMatch = unwrap(vm.displayMatch);
    const currentGame = unwrap(vm.currentGame);

    expect(unwrap(vm.tileState)).toBe('live');
    expect(displayMatch?.id).toBe('live-match');
    expect(currentGame.score1).toBe(11);
    expect(currentGame.score2).toBe(8);
    expect(unwrap(vm.participant1Name)).toBe('Alex Kim');
    expect(publicReadModelsModule.fetchPublicCourts).toHaveBeenCalledWith('spring-open', null);
    wrapper.unmount();
  });

  it('shows idle state with default score when no live or ready match exists on court', async () => {
    publicFixtures.courts = [
      makeCourt('court-1'),
      makeCourt('court-2', makePublicMatch({
        id: 'other-court-live',
        status: 'in_progress',
        games: [{ gameNumber: 1, score1: 3, score2: 2, isComplete: false }],
      })),
    ];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      tileState: 'live' | 'ready' | 'idle' | { value: 'live' | 'ready' | 'idle' };
      currentGame: GameScore | { value: GameScore };
      displayMatch: Match | null | { value: Match | null };
    };
    const currentGame = unwrap(vm.currentGame);

    expect(unwrap(vm.tileState)).toBe('idle');
    expect(unwrap(vm.displayMatch)).toBeNull();
    expect(currentGame.gameNumber).toBe(1);
    expect(currentGame.score1).toBe(0);
    expect(currentGame.score2).toBe(0);
    wrapper.unmount();
  });
});
