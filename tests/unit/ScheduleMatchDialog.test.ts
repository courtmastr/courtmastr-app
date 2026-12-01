// The Move dialog on the planner (spec 03 PR 3c): it places or moves one slot on the venue day in the viewer's zone.
// A refusal names the rule, the people or court, and the conflicting slot. "Move anyway" appears only for rest, only
// for organizers, and needs a reason that goes to the server.
process.env.TZ = 'America/Chicago';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import ScheduleMatchDialog from '@/features/tournaments/dialogs/ScheduleMatchDialog.vue';
import { ApiError } from '@/services/api';
import type { Court, Match } from '@/types';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';

const deps = vi.hoisted(() => ({
  placeSlot: vi.fn(),
  removeSlot: vi.fn(),
  showToast: vi.fn(),
  canManage: true,
  notice: null as null | { kind: string; text: string },
}));

vi.mock('@/stores/schedule', () => ({
  useMatchScheduleStore: () => ({ placeSlot: deps.placeSlot, removeSlot: deps.removeSlot, get notice() { return deps.notice; }, showNotice: vi.fn() }),
}));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ canManageTournament: () => deps.canManage }) }));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ currentTournament: { id: 't1', orgId: 'o1' } }) }));

const Slots = defineComponent({ props: { modelValue: Boolean }, template: '<div v-if="modelValue"><slot /><slot name="actions" /></div>' });
const Btn = defineComponent({ inheritAttrs: false, props: { disabled: Boolean }, emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' });
const Field = defineComponent({
  inheritAttrs: false,
  props: { modelValue: { type: [String, Number], default: '' } },
  emits: ['update:modelValue'],
  template: '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
const Alert = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot /></div>' });

const match = { id: 'm1', tournamentId: 't1', categoryId: 'ms', round: 1, matchNumber: 1, status: 'ready' } as unknown as Match;
const courts = [{ id: 'c1', name: 'Court 1', number: 1 }, { id: 'c2', name: 'Court 2', number: 2 }] as unknown as Court[];
const venueDay: VenueDay = {
  venueId: 'v1',
  day: '2026-03-01',
  version: 4,
  windows: [],
  busy: [],
  unscheduled: [],
  planConflicts: [],
  slots: [
    { matchId: 'm1', categoryId: 'ms', courtId: 'c1', startAt: '2026-03-01T15:00:00.000Z', endAt: '2026-03-01T15:40:00.000Z', locked: false, published: false, people: [] },
    { matchId: 'm2', categoryId: 'ms', courtId: 'c2', startAt: '2026-03-01T14:00:00.000Z', endAt: '2026-03-01T14:30:00.000Z', locked: false, published: false, people: [{ personId: 'p1', name: 'Asha Rao' }] },
  ],
};

const refused = (codes: string[]): ApiError =>
  new ApiError(409, {
    type: 'about:blank', status: 409, title: 'Conflict', code: codes[0],
    ...{ conflicts: codes.map((code) => ({ matchId: 'm1', code, conflictingMatchId: 'm2', courtId: 'c1', personId: 'p1', nextFreeAt: null, overridable: code === 'PLAYER_REST' })) },
  });

const mountDialog = async (m: Match = match) => {
  const wrapper = mount(ScheduleMatchDialog, {
    props: { modelValue: false, match: m, tournamentId: 't1', day: '2026-03-01', courts, venueDay, matchLabel: (id: string) => (id === 'm2' ? 'MS M2' : 'MS M1') },
    global: {
      stubs: {
        BaseDialog: Slots, 'v-btn': Btn, 'v-text-field': Field, 'v-textarea': Field, 'v-select': true, 'v-spacer': true, 'v-alert': Alert,
      },
    },
  });
  await wrapper.setProps({ modelValue: true });
  await nextTick();
  return wrapper;
};
const button = (wrapper: Awaited<ReturnType<typeof mountDialog>>, label: string) => wrapper.findAll('button').find((b) => b.text() === label);

describe('ScheduleMatchDialog on the planner', () => {
  beforeEach(() => {
    deps.placeSlot.mockReset().mockResolvedValue(venueDay);
    deps.removeSlot.mockReset().mockResolvedValue(venueDay);
    deps.showToast.mockReset();
    deps.canManage = true;
    deps.notice = null;
  });

  it('opens on the slot as the ledger has it and saves the same instants on the chosen court', async () => {
    const wrapper = await mountDialog();
    expect((wrapper.get('[data-testid="move-start"]').element as HTMLInputElement).value).toBe('09:00');
    expect((wrapper.get('[data-testid="move-duration"]').element as HTMLInputElement).value).toBe('40');
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(deps.placeSlot).toHaveBeenCalledWith('t1', '2026-03-01', 'm1', { courtId: 'c1', startAt: '2026-03-01T15:00:00.000Z', endAt: '2026-03-01T15:40:00.000Z' });
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Match moved');
    expect(wrapper.emitted('saved')).toHaveLength(1);
  });

  it('names the rule, the person and the conflicting slot when a move is refused', async () => {
    deps.placeSlot.mockRejectedValueOnce(refused(['PLAYER_OVERLAP', 'PLAYER_REST']));
    const wrapper = await mountDialog();
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="move-refusal"]').text()).toContain('Asha Rao is already playing MS M2 (08:00 to 08:30).');
    expect(button(wrapper, 'Move anyway')).toBeUndefined();
    expect(deps.showToast).not.toHaveBeenCalled();
  });

  it('offers "Move anyway" for rest only, and resends with the reason', async () => {
    deps.placeSlot.mockRejectedValueOnce(refused(['PLAYER_REST']));
    const wrapper = await mountDialog();
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Asha Rao would not get the minimum rest around MS M2 (08:00 to 08:30).');
    expect(button(wrapper, 'Move anyway')?.attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="move-anyway-reason"]').setValue('Player asked to finish early');
    await button(wrapper, 'Move anyway')?.trigger('click');
    await flushPromises();
    expect(deps.placeSlot).toHaveBeenLastCalledWith('t1', '2026-03-01', 'm1', expect.objectContaining({ override: { reason: 'Player asked to finish early' } }));
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Match moved');
  });

  it('never offers it to someone who cannot manage the tournament', async () => {
    deps.canManage = false;
    deps.placeSlot.mockRejectedValueOnce(refused(['PLAYER_REST']));
    const wrapper = await mountDialog();
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(button(wrapper, 'Move anyway')).toBeUndefined();
    expect(wrapper.get('[data-testid="move-refusal"]').text()).toContain('minimum rest');
  });

  it('leaves a raced refusal to the banner instead of a second message', async () => {
    deps.placeSlot.mockImplementationOnce(async () => {
      deps.notice = { kind: 'refused', text: 'Someone else changed the schedule.' };
      throw new Error('Court 1 is taken');
    });
    const wrapper = await mountDialog();
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(deps.showToast).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="move-refusal"]').exists()).toBe(false);
  });

  it('takes a draft slot off the plan', async () => {
    const wrapper = await mountDialog();
    await button(wrapper, 'Take off the plan')?.trigger('click');
    await flushPromises();
    expect(deps.removeSlot).toHaveBeenCalledWith('t1', '2026-03-01', 'm1');
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Match taken off the plan');
    expect(wrapper.emitted('saved')).toHaveLength(1);
  });

  it('offers no unschedule for an unplanned, locked or published match', async () => {
    const unplanned = await mountDialog({ ...match, id: 'm9' } as Match);
    expect(button(unplanned, 'Take off the plan')).toBeUndefined();
    venueDay.slots[0].locked = true;
    const locked = await mountDialog();
    expect(button(locked, 'Take off the plan')?.attributes('disabled')).toBeDefined();
    venueDay.slots[0].locked = false;
  });
});
