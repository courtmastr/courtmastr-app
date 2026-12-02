import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import PlayerSearchView from '@/features/public/views/PlayerSearchView.vue';
import type { GlobalPlayer } from '@/types';

const routerPush = vi.fn();

const makePlayer = (id: string, firstName: string, lastName: string): GlobalPlayer =>
  ({
    id,
    firstName,
    lastName,
    email: `${firstName.toLowerCase()}@example.com`,
  }) as GlobalPlayer;

const mockPlayers: GlobalPlayer[] = [makePlayer('p1', 'Alex', 'Able'), makePlayer('p2', 'Sam', 'Baker')];

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
}));

vi.mock('@/stores/players', () => ({
  usePlayersStore: () => ({
    players: mockPlayers,
    fetchPlayers: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/composables/useOpenTournaments', async () => {
  const { ref } = await import('vue');
  return { useOpenTournaments: () => ({ items: ref([]), load: vi.fn().mockResolvedValue(undefined) }) };
});

vi.mock('@/composables/useAsyncOperation', () => ({
  useAsyncOperation: () => ({
    execute: (fn: () => Promise<void>) => fn(),
    loading: false,
  }),
}));

describe('PlayerSearchView row accessibility', () => {
  beforeEach(() => {
    routerPush.mockReset();
  });

  it('renders each player row as a keyboard-operable link', async () => {
    const wrapper = mount(PlayerSearchView, {
      global: { stubs: { 'v-icon': true, 'v-text-field': true, 'v-progress-circular': true, 'v-btn': true, 'v-chip': true, 'v-container': { template: '<div><slot /></div>' }, 'v-theme-provider': { template: '<section><slot /></section>' } } },
    });

    const rows = wrapper.findAll('[role="link"]');
    expect(rows).toHaveLength(2);
    rows.forEach((row) => expect(row.attributes('tabindex')).toBe('0'));

    await rows[1].trigger('keydown.enter');
    expect(routerPush).toHaveBeenCalledWith({ name: 'player-profile', params: { playerId: 'p2' } });
    wrapper.unmount();
  });
});
