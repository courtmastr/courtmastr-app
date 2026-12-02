// Planner windows editor (spec 03 PR 3c): per court, add or remove the tournament's own time ranges for the day. A
// refused booking names who holds the court and until when; a raced refusal is left to the planner's banner.
process.env.TZ = 'America/Chicago';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import CourtWindowsCard from '@/features/tournaments/components/CourtWindowsCard.vue';
import { ApiError } from '@/services/api';
import type { Court } from '@/types';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';

const deps = vi.hoisted(() => ({
  bookWindow: vi.fn(),
  releaseWindow: vi.fn(),
  showToast: vi.fn(),
  notice: null as null | { kind: string; text: string },
}));

vi.mock('@/stores/schedule', () => ({
  useMatchScheduleStore: () => ({ bookWindow: deps.bookWindow, releaseWindow: deps.releaseWindow, get notice() { return deps.notice; } }),
}));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));

const Btn = defineComponent({ inheritAttrs: false, props: { disabled: Boolean }, emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' });
const Field = defineComponent({
  inheritAttrs: false,
  props: { modelValue: { type: [String, Number], default: '' } },
  emits: ['update:modelValue'],
  template: '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
const Pass = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot /><slot name="append" /></div>' });
const Item = defineComponent({ inheritAttrs: false, props: { title: String, subtitle: String }, template: '<div v-bind="$attrs">{{ title }} {{ subtitle }}<slot name="append" /></div>' });

const courts = [{ id: 'c1', name: 'Court 1', number: 1 }, { id: 'c2', name: 'Court 2', number: 2 }] as unknown as Court[];
const venueDay: VenueDay = {
  venueId: 'v1',
  day: '2026-03-01',
  version: 2,
  windows: [
    { id: 'w1', courtId: 'c1', holderName: 'Spring Open', own: true, startAt: '2026-03-01T15:00:00.000Z', endAt: '2026-03-01T18:00:00.000Z' },
    { id: 'w2', courtId: 'c1', holderName: 'Smash Club', own: false, startAt: '2026-03-01T18:00:00.000Z', endAt: '2026-03-01T19:00:00.000Z' },
  ],
  slots: [],
  busy: [],
  unscheduled: [],
  planConflicts: [],
};

const mountCard = () =>
  mount(CourtWindowsCard, {
    props: { tournamentId: 't1', day: '2026-03-01', courts, venueDay },
    global: {
      stubs: {
        'v-card': Pass, 'v-card-title': Pass, 'v-card-text': Pass, 'v-list': Pass, 'v-list-item': Item, 'v-alert': Pass,
        'v-btn': Btn, 'v-text-field': Field, 'v-select': Field,
      },
    },
  });
const button = (wrapper: ReturnType<typeof mountCard>, label: string) => wrapper.findAll('button').find((b) => b.text() === label);

describe('CourtWindowsCard', () => {
  beforeEach(() => {
    deps.bookWindow.mockReset().mockResolvedValue(venueDay);
    deps.releaseWindow.mockReset().mockResolvedValue(venueDay);
    deps.showToast.mockReset();
    deps.notice = null;
  });

  it('lists only the tournament\'s own windows, in the viewer\'s zone, and removes one', async () => {
    const wrapper = mountCard();
    const rows = wrapper.findAll('[data-testid^="window-row-"]');
    expect(rows.map((r) => r.attributes('data-testid'))).toEqual(['window-row-w1']);
    expect(rows[0].text()).toContain('Court 1');
    expect(rows[0].text()).toContain('09:00 to 12:00');
    await rows[0].get('[data-testid="window-remove"]').trigger('click');
    await flushPromises();
    expect(deps.releaseWindow).toHaveBeenCalledWith('t1', '2026-03-01', 'w1');
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Court time removed');
  });

  it('books a court for a time range on the day', async () => {
    const wrapper = mountCard();
    await wrapper.get('[data-testid="window-court"]').setValue('c2');
    await wrapper.get('[data-testid="window-start"]').setValue('08:00');
    await wrapper.get('[data-testid="window-end"]').setValue('10:30');
    await button(wrapper, 'Add')?.trigger('click');
    await flushPromises();
    expect(deps.bookWindow).toHaveBeenCalledWith('t1', '2026-03-01', { courtId: 'c2', startAt: '2026-03-01T14:00:00.000Z', endAt: '2026-03-01T16:30:00.000Z' });
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Court time added');
  });

  it('does not book an end before the start', async () => {
    const wrapper = mountCard();
    await wrapper.get('[data-testid="window-court"]').setValue('c2');
    await wrapper.get('[data-testid="window-start"]').setValue('10:00');
    await wrapper.get('[data-testid="window-end"]').setValue('09:00');
    expect(button(wrapper, 'Add')?.attributes('disabled')).toBeDefined();
  });

  it('names who holds the court and until when', async () => {
    deps.bookWindow.mockRejectedValueOnce(new ApiError(409, {
      type: 'about:blank', status: 409, title: 'Conflict', code: 'COURT_WINDOW_CONFLICT',
      ...{ holderName: 'Smash Club', courtId: 'c1', until: '2026-03-01T19:00:00.000Z' },
    }));
    const wrapper = mountCard();
    await wrapper.get('[data-testid="window-court"]').setValue('c1');
    await wrapper.get('[data-testid="window-start"]').setValue('12:00');
    await wrapper.get('[data-testid="window-end"]').setValue('13:00');
    await button(wrapper, 'Add')?.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="windows-refusal"]').text()).toBe('Court 1 is held by Smash Club until 13:00.');
    expect(deps.showToast).not.toHaveBeenCalled();
  });

  it('leaves a raced refusal to the banner', async () => {
    deps.releaseWindow.mockImplementationOnce(async () => {
      deps.notice = { kind: 'refused', text: 'Someone else changed the schedule.' };
      throw new Error('stale');
    });
    const wrapper = mountCard();
    await wrapper.get('[data-testid="window-remove"]').trigger('click');
    await flushPromises();
    expect(deps.showToast).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="windows-refusal"]').exists()).toBe(false);
  });
});
