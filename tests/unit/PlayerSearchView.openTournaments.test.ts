import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import PlayerSearchView from '@/features/public/views/PlayerSearchView.vue';
import type { PublicOpenTournament } from '@/services/publicReadModels';

const openItems = ref<PublicOpenTournament[]>([]);
const load = vi.fn(async (): Promise<void> => {
  openItems.value = [{
    id: 't1', slug: 'spring-open', name: 'Spring Open',
    startDate: '2026-03-14T15:00:00.000Z', endDate: '2026-03-14T23:00:00.000Z',
    location: 'Main Hall', org: { slug: 'demo-club', name: 'Demo Club' },
  }];
});

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/stores/players', () => ({ usePlayersStore: () => ({ players: [], fetchPlayers: vi.fn().mockResolvedValue(undefined) }) }));
vi.mock('@/composables/useAsyncOperation', () => ({ useAsyncOperation: () => ({ execute: (fn: () => Promise<void>) => fn(), loading: false }) }));
vi.mock('@/composables/useOpenTournaments', () => ({ useOpenTournaments: () => ({ items: openItems, load }) }));

const stubs = {
  'v-icon': true, 'v-text-field': true, 'v-progress-circular': true, 'v-chip': true,
  'v-container': { template: '<div><slot /></div>' },
  'v-theme-provider': { template: '<section><slot /></section>' },
  'router-link': { props: ['to'], template: '<a :href="to"><slot /></a>' },
};

describe('PlayerSearchView open tournaments (redesign PR 6)', () => {
  it('lists tournaments open for registration under the search, linking to their public page', async () => {
    const wrapper = mount(PlayerSearchView, { global: { stubs } });
    await flushPromises();

    expect(load).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('Open for registration');
    const row = wrapper.get('[data-testid="player-search-open-tournament"]');
    expect(row.attributes('href')).toBe('/t/spring-open');
    expect(row.text()).toContain('Spring Open');
    expect(row.text()).toContain('Demo Club');
    expect(row.text()).toContain('Main Hall');
    wrapper.unmount();
  });
});
