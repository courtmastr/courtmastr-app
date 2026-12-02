// Spec 02 section 4.2: five card states (band class plus text label), the on-deck row and its timer, buttons per state.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { Court, Match } from '@/types';
import CourtCard from '@/features/tournaments/components/CourtCard.vue';

vi.mock('@/composables/useParticipantResolver', () => ({ useParticipantResolver: () => ({ getParticipantName: (id?: string) => `Name ${id}` }) }));
vi.mock('@/composables/useMatchDisplay', () => ({ useMatchDisplay: () => ({ formatMatchDuration: (m: number) => `${m}m` }) }));

const court = (overrides: Partial<Court> = {}): Court => ({ id: 'c1', tournamentId: 't1', name: 'Court 1', number: 1, status: 'available', createdAt: new Date(), updatedAt: new Date(), ...overrides });
const match = (id: string, status: Match['status']): Match => ({
  id,
  tournamentId: 't1',
  categoryId: 'cat',
  round: 1,
  matchNumber: 1,
  bracketPosition: { bracket: 'winners', round: 1, position: 1 },
  participant1Id: `${id}a`,
  participant2Id: `${id}b`,
  status,
  scores: [],
  createdAt: new Date(),
  updatedAt: new Date(),
});

const stubs = {
  'v-card': { template: '<div v-bind="$attrs"><slot /></div>' },
  'v-card-item': { template: '<div><slot /><slot name="append" /></div>' },
  'v-card-title': { template: '<div><slot /></div>' },
  'v-card-text': { template: '<div><slot /></div>' },
  'v-card-actions': { template: '<div class="actions"><slot /></div>' },
  'v-chip': { template: '<span class="label"><slot /></span>' },
  'v-icon': { template: '<i />' },
  'v-btn': { props: ['disabled'], emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' },
};

const mountCard = (props: Record<string, unknown>) => mount(CourtCard, { props: { court: court(), callEnabled: true, ...props }, global: { stubs } });

describe('CourtCard states', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['closed', 'CLOSED', { court: court({ status: 'maintenance' }) }],
    ['live', 'LIVE', { match: match('m1', 'in_progress') }],
    ['ready', 'READY', { match: match('m1', 'ready') }],
    ['called', 'CALLED', { onDeckMatch: match('m2', 'scheduled'), calledAt: new Date('2026-12-01T09:59:00Z') }],
    ['free', 'FREE', {}],
  ])('%s shows its band class and label', (state, label, props) => {
    const wrapper = mountCard(props);
    expect(wrapper.find('.court-card').classes()).toContain(`court-card--${state}`);
    expect(wrapper.find('.label').text()).toBe(label);
  });

  it('a free court shows Call next disabled with the queue blocker when no waiting match can be called', async () => {
    const wrapper = mountCard({ callBlockedReason: 'Needs a published time' });
    const button = wrapper.get('[data-testid="court-call-next"]');
    expect(button.attributes('disabled')).toBeDefined();
    await button.trigger('click');
    expect(wrapper.emitted('call')).toBeUndefined();
    expect(wrapper.get('[data-testid="court-call-blocked"]').text()).toBe('Needs a published time');
    expect(mountCard({ match: match('m1', 'in_progress'), callBlockedReason: 'Needs a published time' }).get('[data-testid="court-call-next"]').attributes('disabled')).toBeDefined();
    expect(mountCard({}).find('[data-testid="court-call-blocked"]').exists()).toBe(false);
    expect(mountCard({}).get('[data-testid="court-call-next"]').attributes('disabled')).toBeUndefined();
  });

  it('a live court with a match on deck shows the on-deck row with a ticking timer, Undo and Replace', async () => {
    const onDeck = match('m2', 'scheduled');
    const wrapper = mountCard({ match: match('m1', 'in_progress'), onDeckMatch: onDeck, calledAt: new Date('2026-12-01T09:58:55Z') });
    const row = wrapper.find('[data-testid="court-on-deck"]');
    expect(row.text()).toContain('Name m2a vs Name m2b');
    expect(row.text()).toContain('Called 01:05 ago');
    await vi.advanceTimersByTimeAsync(2000);
    expect(wrapper.find('[data-testid="court-on-deck"]').text()).toContain('Called 01:07 ago');
    await wrapper.find('[data-testid="court-undo-call"]').trigger('click');
    await wrapper.find('[data-testid="court-replace-call"]').trigger('click');
    expect(wrapper.emitted('undo-call')?.[0]).toEqual(['c1', onDeck]);
    expect(wrapper.emitted('replace-call')?.[0]).toEqual(['c1', onDeck]);
    expect(wrapper.find('[data-testid="court-call-next"]').exists()).toBe(false);
  });

  it('a called free court offers Start as its main action, no picker', async () => {
    const onDeck = match('m2', 'scheduled');
    const wrapper = mountCard({ onDeckMatch: onDeck, calledAt: new Date('2026-12-01T09:59:00Z') });
    expect(wrapper.find('[data-testid="court-call-next"]').exists()).toBe(false);
    await wrapper.find('[data-testid="court-start-called"]').trigger('click');
    expect(wrapper.emitted('start')?.[0]).toEqual(['c1', onDeck]);
  });

  it('Call next shows on open courts with nothing on deck, never on a closed court', async () => {
    const free = mountCard({});
    await free.find('[data-testid="court-call-next"]').trigger('click');
    expect(free.emitted('call')?.[0]).toEqual(['c1']);
    expect(mountCard({ match: match('m1', 'in_progress') }).find('[data-testid="court-call-next"]').exists()).toBe(true);
    expect(mountCard({ court: court({ status: 'maintenance' }) }).find('[data-testid="court-call-next"]').exists()).toBe(false);
  });

  it('no call buttons until the board drives the card', () => {
    const wrapper = mountCard({ callEnabled: false, onDeckMatch: match('m2', 'scheduled') });
    expect(wrapper.find('[data-testid="court-start-called"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="court-call-next"]').exists()).toBe(false);
  });

  it('readOnly hides every button', () => {
    const wrapper = mountCard({ readOnly: true, match: match('m1', 'in_progress'), onDeckMatch: match('m2', 'scheduled'), calledAt: new Date() });
    expect(wrapper.findAll('button')).toHaveLength(0);
    expect(wrapper.find('[data-testid="court-on-deck"]').exists()).toBe(true);
  });
});
