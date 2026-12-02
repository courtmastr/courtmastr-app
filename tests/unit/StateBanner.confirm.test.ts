import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
/* eslint-disable vue/one-component-per-file -- test stubs */
import { mount } from '@vue/test-utils';
import StateBanner from '@/features/tournaments/components/StateBanner.vue';
import {
  countOutstandingMatches,
  getStateChangeCopy,
  hasOutstandingMatches,
} from '@/features/tournaments/dialogs/stateChangeCopy';

const listAll = vi.fn();
vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({ listAll }),
}));

// A light stand-in for StateChangeDialog: exposes its props and lets the test confirm it.
const DialogStub = defineComponent({
  name: 'StateChangeDialog',
  props: {
    modelValue: Boolean,
    fromState: { type: String, default: '' },
    toState: { type: String, default: '' },
    loading: Boolean,
    counts: { type: Object, default: null },
    countsLoading: Boolean,
    countsError: Boolean,
  },
  emits: ['update:modelValue', 'confirm'],
  setup(props, { emit }) {
    return () => (props.modelValue
      ? h('button', { 'data-testid': 'dialog-confirm', onClick: () => emit('confirm') }, `${props.fromState}->${props.toState}`)
      : null);
  },
});

const ButtonStub = defineComponent({
  name: 'VBtn',
  inheritAttrs: false,
  emits: ['click'],
  setup(_props, { attrs, slots, emit }) {
    return () => h('button', { 'data-testid': attrs['data-testid'], class: 'v-btn-stub', onClick: () => emit('click') }, slots.default?.());
  },
});

const mountBanner = (props: Record<string, unknown>) => mount(StateBanner, {
  props: { isAdmin: true, nextState: null, ...props } as never,
  global: {
    stubs: {
      StateChangeDialog: DialogStub,
      'v-btn': ButtonStub,
      'v-card': { template: '<div><slot /></div>' },
      'v-card-text': { template: '<div><slot /></div>' },
      'v-sheet': { template: '<div><slot /></div>' },
      'v-chip': { template: '<span><slot /></span>' },
      'v-icon': true,
      'v-spacer': true,
      'v-expand-transition': { template: '<div><slot /></div>' },
    },
  },
});

describe('stateChangeCopy', () => {
  it('names each step with a question and a verb button', () => {
    expect(getStateChangeCopy('DRAFT', 'REG_OPEN')).toMatchObject({ title: 'Open registration?', confirmLabel: 'Open registration' });
    expect(getStateChangeCopy('REG_OPEN', 'REG_CLOSED').title).toBe('Close registration?');
    expect(getStateChangeCopy('BRACKET_GENERATED', 'BRACKET_LOCKED').confirmLabel).toBe('Lock the draw');
    expect(getStateChangeCopy('BRACKET_LOCKED', 'LIVE').confirmLabel).toBe('Start tournament');
    expect(getStateChangeCopy('COMPLETED', 'LIVE')).toMatchObject({ title: 'Reopen this tournament?', confirmLabel: 'Reopen tournament', confirmColor: 'primary' });
  });

  it('asks for an acknowledgement when matches are unfinished or the counts are unknown', () => {
    const done = getStateChangeCopy('LIVE', 'COMPLETED', { onCourt: 0, notPlayed: 0, total: 12 });
    expect(done).toMatchObject({ title: 'Complete the tournament?', requiresAcknowledgement: false, confirmColor: 'primary' });
    expect(done.body).toContain('All 12 matches are finished');
    const open = getStateChangeCopy('LIVE', 'COMPLETED', { onCourt: 3, notPlayed: 2, total: 12 });
    expect(open).toMatchObject({ title: 'Complete with matches unfinished?', confirmLabel: 'Complete anyway', confirmColor: 'error', requiresAcknowledgement: true });
    expect(getStateChangeCopy('LIVE', 'COMPLETED', null).requiresAcknowledgement).toBe(true);
  });

  it('counts matches on court and not played like Match Control', () => {
    const counts = countOutstandingMatches([
      { status: 'in_progress' }, { status: 'in_progress' }, { status: 'in_progress' },
      { status: 'ready' }, { status: 'scheduled' },
      { status: 'completed' }, { status: 'walkover' }, { status: 'cancelled' },
    ]);
    expect(counts).toEqual({ onCourt: 3, notPlayed: 2, total: 8 });
    expect(hasOutstandingMatches(counts)).toBe(true);
    expect(hasOutstandingMatches({ onCourt: 0, notPlayed: 0, total: 3 })).toBe(false);
  });
});

describe('StateBanner confirm flow', () => {
  beforeEach(() => {
    listAll.mockReset();
  });

  it('does not advance until the dialog is confirmed', async () => {
    const wrapper = mountBanner({ state: 'REG_OPEN', nextState: 'REG_CLOSED' });
    await wrapper.find('.v-btn-stub').trigger('click');
    expect(wrapper.emitted('advance')).toBeUndefined();
    const confirm = wrapper.find('[data-testid="dialog-confirm"]');
    expect(confirm.text()).toBe('REG_OPEN->REG_CLOSED');
    await confirm.trigger('click');
    expect(wrapper.emitted('advance')).toHaveLength(1);
  });

  it('passes live stats as unfinished counts when completing from Match Control', async () => {
    const wrapper = mountBanner({
      state: 'LIVE',
      nextState: 'COMPLETED',
      liveStats: { inProgress: 3, remaining: 4, courtsFree: 1, completed: 5, total: 12 },
    });
    // Compact strip: the advance button lives in the expandable details.
    await wrapper.find('.v-btn-stub').trigger('click');
    const advance = wrapper.findAll('.v-btn-stub').find((b) => b.text() === 'Completed');
    await advance!.trigger('click');
    expect(wrapper.findComponent(DialogStub).props('counts')).toEqual({ onCourt: 3, notPlayed: 4, total: 12 });
    expect(listAll).not.toHaveBeenCalled();
  });

  it('loads unfinished counts when the parent has no live stats', async () => {
    listAll.mockResolvedValue([{ status: 'in_progress' }, { status: 'completed' }]);
    const wrapper = mountBanner({ state: 'LIVE', nextState: 'COMPLETED', tournamentId: 't1' });
    await wrapper.find('.v-btn-stub').trigger('click');
    await nextTick();
    await nextTick();
    expect(listAll).toHaveBeenCalledWith('t1', {});
    expect(wrapper.findComponent(DialogStub).props('counts')).toEqual({ onCourt: 1, notPlayed: 0, total: 2 });
  });

  it('shows Reopen tournament when completed and emits revert only after confirming', async () => {
    const wrapper = mountBanner({ state: 'COMPLETED', nextState: null });
    const reopen = wrapper.find('[data-testid="reopen-tournament"]');
    expect(reopen.text()).toContain('Reopen tournament');
    await reopen.trigger('click');
    expect(wrapper.emitted('revert')).toBeUndefined();
    expect(wrapper.find('[data-testid="dialog-confirm"]').text()).toBe('COMPLETED->LIVE');
    await wrapper.find('[data-testid="dialog-confirm"]').trigger('click');
    expect(wrapper.emitted('revert')).toHaveLength(1);
    expect(wrapper.emitted('advance')).toBeUndefined();
  });

  it('hides Reopen for non-admins and closes the dialog once the state changes', async () => {
    expect(mountBanner({ state: 'COMPLETED', isAdmin: false }).find('[data-testid="reopen-tournament"]').exists()).toBe(false);
    const wrapper = mountBanner({ state: 'REG_OPEN', nextState: 'REG_CLOSED' });
    await wrapper.find('.v-btn-stub').trigger('click');
    expect(wrapper.findComponent(DialogStub).props('modelValue')).toBe(true);
    await wrapper.setProps({ state: 'REG_CLOSED', nextState: 'SEEDING' } as never);
    expect(wrapper.findComponent(DialogStub).props('modelValue')).toBe(false);
  });
});

describe('StateBanner header variant (redesign PR 4)', () => {
  const headerStubs = {
    'v-menu': { template: '<div><slot name="activator" :props="{}" /><slot /></div>' },
    'v-list': { template: '<div><slot /></div>' },
    'v-list-item': { props: ['title'], template: '<button class="item-stub" @click="$emit(\'click\')">{{ title }}</button>' },
  };
  const mountHeader = (props: Record<string, unknown>) => mount(StateBanner, {
    props: { variant: 'header', isAdmin: true, nextState: null, ...props } as never,
    global: { stubs: { StateChangeDialog: DialogStub, 'v-btn': ButtonStub, 'v-icon': true, ...headerStubs } },
  });
  const live = (completed: number) => ({ inProgress: 0, remaining: 12 - completed, courtsFree: 2, completed, total: 12 });

  it('shows the next step as a button before Live and confirms it in the same dialog', async () => {
    const wrapper = mountHeader({ state: 'REG_OPEN', nextState: 'REG_CLOSED' });
    const primary = wrapper.find('[data-testid="state-header-primary"]');
    expect(primary.text()).toBe('Move to Registration Closed');
    await primary.trigger('click');
    expect(wrapper.emitted('advance')).toBeUndefined();
    await wrapper.find('[data-testid="dialog-confirm"]').trigger('click');
    expect(wrapper.emitted('advance')).toHaveLength(1);
  });

  it('keeps Complete tournament in the menu while matches remain', () => {
    const wrapper = mountHeader({ state: 'LIVE', nextState: 'COMPLETED', liveStats: live(5) });
    expect(wrapper.find('[data-testid="state-header-primary"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="state-header-complete"]').text()).toBe('Complete tournament');
  });

  it('shows Complete tournament as a button once every match is finished', async () => {
    const wrapper = mountHeader({ state: 'LIVE', nextState: 'COMPLETED', liveStats: live(12) });
    const primary = wrapper.find('[data-testid="state-header-primary"]');
    expect(primary.text()).toBe('Complete tournament');
    expect(wrapper.find('[data-testid="state-header-complete"]').exists()).toBe(false);
    await primary.trigger('click');
    expect(wrapper.findComponent(DialogStub).props('counts')).toEqual({ onCourt: 0, notPlayed: 0, total: 12 });
  });

  it('offers Reopen from the menu when completed and nothing to non-admins', async () => {
    const wrapper = mountHeader({ state: 'COMPLETED' });
    await wrapper.find('[data-testid="reopen-tournament"]').trigger('click');
    await wrapper.find('[data-testid="dialog-confirm"]').trigger('click');
    expect(wrapper.emitted('revert')).toHaveLength(1);
    const viewer = mountHeader({ state: 'LIVE', nextState: 'COMPLETED', isAdmin: false, liveStats: live(12) });
    expect(viewer.find('[data-testid="state-header-primary"]').exists()).toBe(false);
    expect(viewer.find('[data-testid="state-header-menu"]').exists()).toBe(false);
  });
});
