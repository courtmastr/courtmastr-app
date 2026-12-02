// Venue setup on the Courts screen (spec 03): org staff see which org venue the tournament plays at, move it to another
// one or to a new one, and the courts follow. A refusal (a court still holds a match, matches still planned) is shown.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import VenueCard from '@/features/tournaments/components/VenueCard.vue';
import { ApiError } from '@/services/api';

const deps = vi.hoisted(() => ({
  venues: [] as Array<{ id: string; name: string }>,
  loadVenues: vi.fn(),
  createVenue: vi.fn(),
  setTournamentVenue: vi.fn(),
  fetchTournament: vi.fn(),
  showToast: vi.fn(),
  role: 'admin' as string | null,
  tournament: { id: 't1', orgId: 'o1', venueId: 'v1' } as { id: string; orgId?: string; venueId?: string },
}));

vi.mock('@/stores/venues', () => ({
  useVenueStore: () => ({
    get venues() { return deps.venues; },
    loadVenues: deps.loadVenues, createVenue: deps.createVenue, setTournamentVenue: deps.setTournamentVenue,
  }),
}));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ get currentTournament() { return deps.tournament; }, fetchTournament: deps.fetchTournament }) }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isSuperAdmin: false, orgRole: () => deps.role }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));

const Pass = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot /></div>' });
const Btn = defineComponent({ inheritAttrs: false, props: { disabled: Boolean }, emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' });
const Field = defineComponent({
  inheritAttrs: false,
  props: { modelValue: { type: [String, Number], default: '' } },
  emits: ['update:modelValue'],
  template: '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});

const mountCard = async () => {
  const wrapper = mount(VenueCard, {
    props: { tournamentId: 't1' },
    global: { stubs: { 'v-dialog': Pass, 'v-card-actions': Pass, 'v-spacer': Pass, 'v-card': Pass, 'v-card-title': Pass, 'v-card-text': Pass, 'v-alert': Pass, 'v-btn': Btn, 'v-select': Field, 'v-text-field': Field } },
  });
  await flushPromises();
  return wrapper;
};
const button = (wrapper: Awaited<ReturnType<typeof mountCard>>, label: string) => wrapper.findAll('button').find((b) => b.text() === label);

describe('VenueCard', () => {
  beforeEach(() => {
    deps.venues = [{ id: 'v1', name: 'Main Hall' }, { id: 'v2', name: 'North Gym' }];
    deps.loadVenues.mockReset().mockResolvedValue(deps.venues);
    deps.createVenue.mockReset().mockResolvedValue({ id: 'v3', name: 'Annex' });
    deps.setTournamentVenue.mockReset().mockResolvedValue({ id: 'v2', name: 'North Gym' });
    deps.fetchTournament.mockReset().mockResolvedValue(undefined);
    deps.showToast.mockReset();
    deps.role = 'admin';
    deps.tournament = { id: 't1', orgId: 'o1', venueId: 'v1' };
  });

  it('shows the org venue the tournament plays at', async () => {
    const wrapper = await mountCard();
    expect(deps.loadVenues).toHaveBeenCalledWith('o1');
    expect(wrapper.get('[data-testid="venue-current"]').text()).toBe('Plays on: Main Hall');
  });

  it('says the tournament has its own courts when it is not at an org venue', async () => {
    deps.tournament = { id: 't1', orgId: 'o1', venueId: 't1' };
    const wrapper = await mountCard();
    expect(wrapper.get('[data-testid="venue-current"]').text()).toBe('Plays on: Own courts');
  });

  it('moves to another org venue and reloads the tournament so its courts follow', async () => {
    const wrapper = await mountCard();
    expect(button(wrapper, 'Move here')?.attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="venue-select"]').setValue('v2');
    await button(wrapper, 'Move here')?.trigger('click');
    await flushPromises();
    expect(deps.setTournamentVenue).toHaveBeenCalledWith('t1', 'v2');
    expect(deps.fetchTournament).toHaveBeenCalledWith('t1');
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Now playing at North Gym');
  });

  it('creates a venue and moves there', async () => {
    const wrapper = await mountCard();
    await wrapper.get('[data-testid="venue-new-name"]').setValue('  Annex ');
    await button(wrapper, 'Create and move')?.trigger('click');
    await flushPromises();
    expect(deps.createVenue).toHaveBeenCalledWith('o1', 'Annex');
    expect(deps.setTournamentVenue).toHaveBeenCalledWith('t1', 'v3');
  });

  it('shows why a move was refused', async () => {
    deps.setTournamentVenue.mockRejectedValueOnce(new ApiError(409, {
      type: 'about:blank', status: 409, title: 'Conflict', code: 'VENUE_HAS_PLAN',
      detail: 'Matches are still planned on courts of the current venue. Unschedule them before changing venue.',
    }));
    const wrapper = await mountCard();
    await wrapper.get('[data-testid="venue-select"]').setValue('v2');
    await button(wrapper, 'Move here')?.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="venue-refusal"]').text()).toContain('Unschedule them before changing venue.');
    expect(deps.fetchTournament).not.toHaveBeenCalled();
  });

  it('is not shown to a tournament organizer outside the org', async () => {
    deps.role = null;
    const wrapper = await mountCard();
    expect(wrapper.find('[data-testid="venue-card"]').exists()).toBe(false);
    expect(deps.loadVenues).not.toHaveBeenCalled();
  });
});
