import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import LeagueRoster from '@/features/league/components/LeagueRoster.vue';

const league = vi.hoisted(() => ({
  roster: [{ id: 'tp1', firstName: 'Ana', lastName: 'Lee', email: 'ana@x.test', globalPlayerId: 'g1' }] as { id: string; firstName: string; lastName: string; email?: string; globalPlayerId?: string }[],
  addRosterPlayer: vi.fn(),
  removeRosterPlayer: vi.fn(),
}));
const players = vi.hoisted(() => ({
  players: [
    { id: 'g1', firstName: 'Ana', lastName: 'Lee', email: 'ana@x.test', identityStatus: 'active' },
    { id: 'g2', firstName: 'Ben', lastName: 'Ng', email: 'ben@x.test', identityStatus: 'active' },
  ],
  fetchOrgPlayers: vi.fn(),
}));
vi.mock('@/stores/league', () => ({ useLeagueStore: () => league }));
vi.mock('@/stores/players', () => ({ usePlayersStore: () => players }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: vi.fn() }) }));

const pass = (tag: string) => defineComponent({ inheritAttrs: false, setup: (_, { slots, attrs }) => () => h(tag, attrs, [slots.default?.(), slots.append?.()]) });
const Dialog = defineComponent({
  props: { modelValue: Boolean, title: String },
  emits: ['confirm', 'update:modelValue'],
  setup: (props, { slots, emit }) => () => (props.modelValue ? h('section', { 'data-title': props.title }, [slots.default?.(), h('button', { class: 'confirm', onClick: () => emit('confirm') })]) : null),
});
const Autocomplete = defineComponent({
  props: { items: { type: Array, default: () => [] }, modelValue: { type: String, default: null } },
  emits: ['update:modelValue'],
  setup: (props, { attrs }) => () => h('div', attrs, (props.items as { value: string; title: string }[]).map((i) => h('span', { class: 'option' }, i.title))),
});
const stubs = {
  'v-card': pass('div'), 'v-card-item': pass('div'), 'v-card-title': pass('div'), 'v-card-text': pass('div'),
  'v-list': pass('ul'), 'v-list-item': defineComponent({ props: { title: String }, setup: (p, { slots }) => () => h('li', [p.title, slots.append?.()]) }),
  'v-btn': defineComponent({ inheritAttrs: false, setup: (_, { slots, attrs }) => () => h('button', attrs, slots.default?.()) }),
  'v-btn-toggle': pass('div'), 'v-text-field': pass('div'), 'v-autocomplete': Autocomplete, BaseDialog: Dialog,
};

describe('LeagueRoster (spec 05 enrolment)', () => {
  beforeEach(() => {
    league.addRosterPlayer.mockReset().mockResolvedValue(undefined);
    league.removeRosterPlayer.mockReset().mockResolvedValue(undefined);
    players.fetchOrgPlayers.mockReset().mockResolvedValue(undefined);
  });

  it('offers only club players not yet in the league and enrols the chosen one by its global id', async () => {
    const wrapper = mount(LeagueRoster, { props: { tournamentId: 't1', orgId: 'o1' }, global: { stubs } });
    expect(wrapper.text()).toContain('Players (1)');
    await wrapper.get('[data-testid="league-roster-add"]').trigger('click');
    await Promise.resolve();
    expect(players.fetchOrgPlayers).toHaveBeenCalledWith('o1');
    expect(wrapper.findAll('.option').map((o) => o.text())).toEqual(['Ben Ng']);
    (wrapper.vm as unknown as { chosen: string }).chosen = 'g2';
    await wrapper.vm.$nextTick();
    await wrapper.get('section[data-title="Add player"] .confirm').trigger('click');
    expect(league.addRosterPlayer).toHaveBeenCalledWith('t1', { firstName: 'Ben', lastName: 'Ng', email: 'ben@x.test', globalPlayerId: 'g2' });
  });

  it('adds a new player by name and removes one after confirming', async () => {
    const wrapper = mount(LeagueRoster, { props: { tournamentId: 't1' }, global: { stubs } });
    await wrapper.get('[data-testid="league-roster-add"]').trigger('click');
    const vm = wrapper.vm as unknown as { mode: string; form: { firstName: string; lastName: string; email: string } };
    vm.mode = 'new';
    vm.form = { firstName: 'Cal', lastName: 'Ray', email: '' };
    await wrapper.vm.$nextTick();
    await wrapper.get('section[data-title="Add player"] .confirm').trigger('click');
    expect(league.addRosterPlayer).toHaveBeenCalledWith('t1', { firstName: 'Cal', lastName: 'Ray', email: '' });

    await wrapper.get('[aria-label="Remove Ana Lee"]').trigger('click');
    await wrapper.get('section[data-title="Remove player"] .confirm').trigger('click');
    expect(league.removeRosterPlayer).toHaveBeenCalledWith('t1', 'tp1');
  });
});
