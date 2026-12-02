// Courts screen (spec 06 6b): each card shows its state band, what is on court and the next planned match; courts are
// reordered by drag or by Move earlier / Move later; maintenance asks for a reason in a dialog.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import CourtManagement from '@/features/tournaments/components/CourtManagement.vue';

const deps = vi.hoisted(() => ({
  courts: [] as Array<{ id: string; name: string; number: number; status: string }>,
  board: null as unknown,
  reorderCourts: vi.fn(),
  setCourtMaintenance: vi.fn(),
  loadBoard: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({ get courts() { return deps.courts; }, reorderCourts: deps.reorderCourts, setCourtMaintenance: deps.setCourtMaintenance, restoreCourtFromMaintenance: vi.fn() }),
}));
vi.mock('@/stores/courtQueue', () => ({ useCourtQueueStore: () => ({ boardTournamentId: 't1', get board() { return deps.board; }, loadBoard: deps.loadBoard }) }));
vi.mock('@/stores/matches', () => ({ useMatchStore: () => ({ findMatch: () => undefined }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));

const Pass = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot name="prepend" /><slot /><slot name="append" /></div>' });
const Btn = defineComponent({ inheritAttrs: false, props: { disabled: Boolean }, emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' });
const Menu = defineComponent({ template: '<div><slot name="activator" :props="{}" /><slot /></div>' });
const Dialog = defineComponent({ props: { modelValue: Boolean }, template: '<div v-if="modelValue"><slot /></div>' });
const Field = defineComponent({ inheritAttrs: false, props: { modelValue: { type: [String, Number], default: '' } }, emits: ['update:modelValue'], template: '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' });
const Draggable = defineComponent({
  props: { modelValue: { type: Array, default: () => [] } },
  setup: (props, { slots }) => () => h('div', (props.modelValue as unknown[]).map((element, index) => slots.item?.({ element, index }))),
});

const court = (id: string, number: number, status = 'available') => ({ id, tournamentId: 't1', name: `Court ${number}`, number, status });
const apiMatch = (id: string, extra: Record<string, unknown> = {}) => ({
  id, tournamentId: 't1', categoryId: 'c1', round: 1, matchNumber: 1, status: 'ready', participant1Id: 'r1', participant2Id: 'r2', participant1Name: 'Ana', participant2Name: 'Ben',
  scores: [], version: 1, createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z', ...extra,
});

const mountScreen = async () => {
  const wrapper = mount(CourtManagement, {
    props: { tournamentId: 't1' },
    global: {
      stubs: {
        draggable: Draggable, 'v-row': Pass, 'v-col': Pass, 'v-card': Pass, 'v-card-item': Pass, 'v-card-title': Pass, 'v-card-text': Pass, 'v-card-actions': Pass,
        'v-chip': Pass, 'v-icon': Pass, 'v-spacer': Pass, 'v-btn': Btn, 'v-dialog': Dialog, 'v-text-field': Field, 'v-select': Field, 'v-list-item': Pass, 'v-list': Pass, 'v-menu': Menu,
      },
    },
  });
  await flushPromises();
  return wrapper;
};

describe('Courts screen', () => {
  beforeEach(() => {
    deps.courts = [court('c1', 1), court('c2', 2), court('c3', 3, 'maintenance')];
    deps.board = {
      courts: [
        { court: court('c1', 1, 'in_use'), currentMatch: apiMatch('m1', { status: 'in_progress', courtId: 'c1' }), onDeckMatch: null, calledAt: null },
        { court: court('c2', 2), currentMatch: null, onDeckMatch: null, calledAt: null },
      ],
      waiting: [{ match: apiMatch('m2', { plannedCourtId: 'c2', plannedStartAt: '2026-12-05T18:30:00Z' }), blockers: [] }],
    };
    deps.reorderCourts.mockReset().mockResolvedValue(undefined);
    deps.setCourtMaintenance.mockReset().mockResolvedValue({ reassignedMatches: [] });
    deps.loadBoard.mockReset().mockResolvedValue(null);
    deps.showToast.mockReset();
  });

  it('shows the band, the match on court and the next planned match', async () => {
    const wrapper = await mountScreen();
    expect(deps.loadBoard).toHaveBeenCalledWith('t1');
    const cards = wrapper.findAll('[data-testid="court-card"]');
    expect(cards.map((c) => c.get('[data-testid="court-band"]').text())).toEqual(['LIVE', 'FREE', 'CLOSED']);
    expect(cards[0]!.get('[data-testid="court-current"]').text()).toBe('Now: Ana vs Ben');
    expect(cards[1]!.get('[data-testid="court-next"]').text()).toContain('Next: Ana vs Ben at');
  });

  it('moves a court later without dragging', async () => {
    const wrapper = await mountScreen();
    expect(wrapper.findAll('[data-testid="court-move-earlier"]')[0]!.attributes('disabled')).toBeDefined();
    await wrapper.findAll('[data-testid="court-move-later"]')[0]!.trigger('click');
    await flushPromises();
    expect(deps.reorderCourts).toHaveBeenCalledWith('t1', ['c2', 'c1', 'c3']);
  });

  it('asks for a reason before maintenance', async () => {
    const wrapper = await mountScreen();
    await wrapper.findAll('[data-testid="court-maintenance-btn"]')[0]!.trigger('click');
    expect(wrapper.get('[data-testid="maintenance-confirm"]').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="maintenance-reason"]').setValue('  Wet floor ');
    await wrapper.get('[data-testid="maintenance-confirm"]').trigger('click');
    await flushPromises();
    expect(deps.setCourtMaintenance).toHaveBeenCalledWith('t1', 'c1', 'Wet floor');
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Court 1 set to maintenance');
  });
});
