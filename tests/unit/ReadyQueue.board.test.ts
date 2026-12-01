// Spec 02 section 4.4: the waiting queue from the court board. Blockers by name; a hard blocker disables Call and
// Assign; soft-only blockers offer Override to organizers only, and the override sends its reason.
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { Court, Match } from '@/types';
import type { WaitingEntry } from '@/features/tournaments/composables/useCourtBoard';
import type { AssignmentBlocker } from '@/features/tournaments/utils/blockerText';
import ReadyQueue from '@/features/tournaments/components/ReadyQueue.vue';

vi.mock('@/composables/useMatchIdentification', () => ({ useMatchIdentification: () => ({ formatMatchNumber: () => 'MS #1' }) }));

const match = (id: string): Match => ({
  id,
  tournamentId: 't1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: { bracket: 'winners', round: 1, position: 1 },
  participant1Id: `${id}-a`,
  participant2Id: `${id}-b`,
  status: 'scheduled',
  scores: [],
  createdAt: new Date('2026-12-01T09:00:00Z'),
  updatedAt: new Date('2026-12-01T09:00:00Z'),
});

const entry = (id: string, blockers: AssignmentBlocker[] = []): WaitingEntry => ({
  match: match(id),
  blockers,
  hardBlocked: blockers.some((b) => !b.soft),
  overridable: blockers.length > 0 && blockers.every((b) => b.soft),
});

const court = (id: string, name: string): Court => ({ id, tournamentId: 't1', name, number: 1, status: 'available', createdAt: new Date(), updatedAt: new Date() });

const stubs = {
  'v-icon': { template: '<i><slot /></i>' },
  'v-list': { template: '<div><slot /></div>' },
  'v-list-item': { props: ['title'], emits: ['click'], template: '<div v-bind="$attrs" @click="$emit(\'click\')"><slot name="prepend" />{{ title }}<slot /><slot name="append" /></div>' },
  'v-list-item-title': { template: '<div><slot /></div>' },
  'v-list-item-subtitle': { template: '<div><slot /></div>' },
  'v-divider': { template: '<hr />' },
  'v-chip': { template: '<span class="chip"><slot /></span>' },
  'v-btn': { props: ['disabled'], emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>' },
  'v-spacer': { template: '<span />' },
  'v-menu': { template: '<div><slot name="activator" :props="{}" /><slot /></div>' },
  'v-dialog': { props: ['modelValue'], template: '<div v-if="modelValue"><slot /></div>' },
  'v-card': { template: '<div v-bind="$attrs"><slot /></div>' },
  'v-card-title': { template: '<div><slot /></div>' },
  'v-card-text': { template: '<div><slot /></div>' },
  'v-card-actions': { template: '<div><slot /></div>' },
  'v-select': { props: ['modelValue'], template: '<select />' },
  'v-textarea': { props: ['modelValue'], emits: ['update:modelValue'], template: '<textarea v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' },
};

const mountQueue = (waiting: WaitingEntry[], extra: Record<string, unknown> = {}) =>
  mount(ReadyQueue, {
    props: {
      matches: [],
      categories: [],
      getParticipantName: (id?: string) => (id === 'mx-a' ? 'Pat' : id ?? ''),
      getCategoryName: () => "Men's Singles",
      waiting,
      callableCourts: [court('c1', 'Court 1'), court('c2', 'Court 2')],
      ...extra,
    },
    global: { stubs },
  });

describe('ReadyQueue with the court board', () => {
  it('lists the board rows in server order with blockers by name', () => {
    const wrapper = mountQueue([entry('m2'), entry('m1', [{ code: 'PLAYER_BUSY', soft: false, personName: 'Pat', courtName: 'Court 3' }])]);
    const text = wrapper.text();
    expect(text.indexOf('m2-a')).toBeLessThan(text.indexOf('m1-a'));
    expect(wrapper.find('[data-testid="queue-blockers"]').text()).toContain('Pat is on Court 3');
  });

  it('a clear match offers Call to court with each callable court, and Assign', async () => {
    const wrapper = mountQueue([entry('m1')]);
    expect(wrapper.text()).toContain('Assign');
    await wrapper.find('[data-testid="queue-call-court-c2"]').trigger('click');
    expect(wrapper.emitted('call')?.[0]?.[0]).toEqual({ matchId: 'm1', courtId: 'c2' });
  });

  it('a hard blocker hides Call, Assign and Override, even for organizers', () => {
    const wrapper = mountQueue([entry('m1', [{ code: 'PLAYER_BUSY', soft: false }, { code: 'REST_TIME', soft: true }])], { canOverride: true });
    expect(wrapper.find('[data-testid="queue-call"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="queue-override"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Assign');
  });

  it('soft blockers show Override to organizers only', () => {
    const soft = [entry('m1', [{ code: 'NOT_CHECKED_IN', soft: true, personName: 'Quinn' }])];
    expect(mountQueue(soft, { canOverride: false }).find('[data-testid="queue-override"]').exists()).toBe(false);
    expect(mountQueue(soft, { canOverride: true }).find('[data-testid="queue-override"]').exists()).toBe(true);
  });

  it('Override needs a reason and sends it with the call', async () => {
    const wrapper = mountQueue([entry('m1', [{ code: 'REST_TIME', soft: true, personName: 'Rae' }])], { canOverride: true });
    await wrapper.find('[data-testid="queue-override"]').trigger('click');
    const confirm = wrapper.find('[data-testid="override-confirm"]');
    expect(confirm.attributes('disabled')).toBeDefined();
    await wrapper.find('[data-testid="override-reason"]').setValue('Player agreed to play now');
    expect(wrapper.find('[data-testid="override-confirm"]').attributes('disabled')).toBeUndefined();
    await wrapper.find('[data-testid="override-confirm"]').trigger('click');
    expect(wrapper.emitted('call')?.[0]?.[0]).toEqual({ matchId: 'm1', courtId: 'c1', overrideReason: 'Player agreed to play now' });
  });

  it('Call to court waits when no court can take a call', () => {
    const wrapper = mountQueue([entry('m1')], { callableCourts: [] });
    expect(wrapper.find('[data-testid="queue-call"]').attributes('disabled')).toBeDefined();
  });
});

describe('ReadyQueue with the court board and page gates', () => {
  it('a match the server clears but the page blocks (no published time) shows the reason and offers no Call or Assign', () => {
    const wrapper = mountQueue([entry('m1')], {
      canAssignMatch: () => false,
      getAssignBlockedReason: () => 'Needs a published time',
    });
    expect(wrapper.text()).toContain('Needs a published time');
    expect(wrapper.find('[data-testid="queue-call"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Assign');
  });
});
