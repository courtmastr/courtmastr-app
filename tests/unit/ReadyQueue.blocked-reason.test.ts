import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { Match } from '@/types';
import ReadyQueue from '@/features/tournaments/components/ReadyQueue.vue';

vi.mock('@/composables/useMatchIdentification', () => ({
  useMatchIdentification: () => ({
    formatMatchNumber: () => 'MD #2',
  }),
}));

const makeMatch = (overrides: Partial<Match> = {}): Match => ({
  id: 'match-1',
  tournamentId: 't1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 2,
  bracketPosition: {
    bracket: 'winners',
    round: 1,
    position: 2,
  },
  participant1Id: 'reg-1',
  participant2Id: 'reg-2',
  status: 'ready',
  scheduleStatus: 'draft',
  scores: [],
  createdAt: new Date('2026-02-27T09:00:00.000Z'),
  updatedAt: new Date('2026-02-27T09:00:00.000Z'),
  ...overrides,
});

const mountQueue = (match: Match, canAssign: boolean, extra: { heldMatchIds?: Set<string>; allBlockedByPublish?: boolean } = {}) =>
  mount(ReadyQueue, {
      props: {
        ...extra,
        matches: [match],
        categories: [
          {
            id: 'cat-1',
            tournamentId: 't1',
            name: "Men's Doubles",
            type: 'doubles',
            gender: 'men',
            ageGroup: 'open',
            format: 'pool_to_elimination',
            seedingEnabled: true,
            status: 'active',
            createdAt: new Date('2026-02-27T09:00:00.000Z'),
            updatedAt: new Date('2026-02-27T09:00:00.000Z'),
          },
        ],
        getParticipantName: (registrationId?: string) => registrationId ?? 'Unknown',
        getCategoryName: () => "Men's Doubles",
        enableAssign: true,
        canAssignMatch: () => canAssign,
        getAssignBlockedReason: () => 'Waiting for check-in • Needs a published time',
      },
      global: {
        stubs: {
          'v-icon': { template: '<i><slot /></i>' },
          'v-list': { template: '<div><slot /></div>' },
          'v-list-item': { template: '<div><slot name="prepend" /><slot /><slot name="append" /></div>' },
          'v-list-item-title': { template: '<div><slot /></div>' },
          'v-list-item-subtitle': { template: '<div><slot /></div>' },
          'v-divider': { template: '<hr />' },
          'v-chip': { template: '<span><slot /></span>' },
          'v-btn': { template: '<button><slot /></button>' },
          'v-spacer': { template: '<span />' },
        },
      },
    });

describe('ReadyQueue blocked reason messaging', () => {
  it('renders the full organizer-facing blocker summary when a ready match cannot be assigned', () => {
    const wrapper = mountQueue(makeMatch(), false);

    expect(wrapper.text()).toContain('Waiting for check-in');
    expect(wrapper.text()).toContain('Needs a published time');
    expect(wrapper.text()).not.toContain('Assign');
  });

  // On the API a queued match is `scheduled` until it is on a court (court assignment makes it `ready`).
  it('treats a scheduled match without a court as queued: blocker shown, or Assign when eligible', () => {
    expect(mountQueue(makeMatch({ status: 'scheduled' }), false).text()).toContain('Needs a published time');
    expect(mountQueue(makeMatch({ status: 'scheduled' }), true).text()).toContain('Assign');
    expect(mountQueue(makeMatch({ status: 'ready', courtId: 'court-1' }), true).text()).not.toContain('Assign');
  });

  it('shows a held match with "On hold" and a Resume button instead of Assign (T-18)', async () => {
    const wrapper = mountQueue(makeMatch({ status: 'scheduled' }), true, { heldMatchIds: new Set(['match-1']) });

    expect(wrapper.text()).toContain('On hold');
    expect(wrapper.text()).not.toContain('Assign');
    const resume = wrapper.findAll('button').find((button) => button.text() === 'Resume');
    await resume?.trigger('click');
    expect(wrapper.emitted('resume')?.[0]?.[0]).toMatchObject({ matchId: 'match-1', categoryId: 'cat-1' });
  });

  it('offers "Publish schedule" in the header when every waiting match needs a published time (T-10)', async () => {
    const wrapper = mountQueue(makeMatch({ status: 'scheduled' }), false, { allBlockedByPublish: true });
    const publish = wrapper.findAll('button').find((button) => button.text() === 'Publish schedule');

    expect(publish).toBeDefined();
    await publish?.trigger('click');
    expect(wrapper.emitted('publishSchedule')).toHaveLength(1);
  });
});
