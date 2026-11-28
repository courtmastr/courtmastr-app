import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import ManageSeedsDialog from '@/features/tournaments/dialogs/ManageSeedsDialog.vue';

const store = vi.hoisted(() => ({
  state: null as null | {
    players: Array<{ id: string; firstName: string; lastName: string }>;
    registrations: Array<{ id: string; categoryId: string; playerId: string; status: string; teamName?: string; seed?: number }>;
    fetchPlayers: ReturnType<typeof vi.fn>;
    batchUpdateSeeds: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => store.state,
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({ showToast: vi.fn() }),
}));

vi.mock('@/composables/useParticipantResolver', () => ({
  useParticipantResolver: () => ({
    getParticipantName: (id: string) => {
      const registration = store.state?.registrations.find((r) => r.id === id);
      const player = store.state?.players.find((p) => p.id === registration?.playerId);
      return player ? `${player.firstName} ${player.lastName}` : 'Unknown';
    },
  }),
}));

const mountDialog = () =>
  shallowMount(ManageSeedsDialog, {
    props: { modelValue: true, tournamentId: 't1', categoryId: 'cat-1' },
    global: { stubs: { 'v-dialog': { template: '<div><slot /></div>' } } },
  });

describe('ManageSeedsDialog player names (T-49)', () => {
  beforeEach(() => {
    store.state = reactive({
      players: [],
      registrations: [{ id: 'reg-1', categoryId: 'cat-1', playerId: 'p1', status: 'approved' }],
      fetchPlayers: vi.fn(async () => {
        store.state!.players.push({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace' });
      }),
      batchUpdateSeeds: vi.fn(),
    });
  });

  it('loads the players itself when the page has not, then leaves the loading state', async () => {
    const wrapper = mountDialog();
    expect(store.state!.fetchPlayers).toHaveBeenCalledWith('t1');
    await flushPromises();

    expect(wrapper.find('[data-testid="seeds-loading"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Ada Lovelace');
  });

  it('does not stay in the loading state when the player list comes back empty', async () => {
    store.state!.fetchPlayers = vi.fn(async () => undefined);
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find('[data-testid="seeds-loading"]').exists()).toBe(false);
  });

  it('does not refetch when the players are already loaded', async () => {
    store.state!.players.push({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace' });
    mountDialog();
    await flushPromises();

    expect(store.state!.fetchPlayers).not.toHaveBeenCalled();
  });
});
