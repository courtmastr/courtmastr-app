import { describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import LeaderboardTable from '@/components/leaderboard/LeaderboardTable.vue';
import type { LeaderboardEntry, TiebreakerResolution } from '@/types/leaderboard';

const makeEntry = (overrides: Partial<LeaderboardEntry> = {}): LeaderboardEntry => ({
  rank: 1,
  registrationId: 'r1',
  participantName: 'Liam Novak',
  participantType: 'player',
  categoryId: 'ms',
  categoryName: "Men's Singles",
  matchesPlayed: 2,
  matchesWon: 2,
  matchesLost: 0,
  matchPoints: 4,
  gamesWon: 4,
  gamesLost: 1,
  gameDifference: 3,
  pointsFor: 100,
  pointsAgainst: 80,
  pointDifference: 20,
  winRate: 100,
  eliminated: false,
  ...overrides,
} as LeaderboardEntry);

// A light v-data-table stand-in: renders the headers and the item.* slots of each row.
const VDataTableStub = defineComponent({
  props: { items: { type: Array, default: () => [] }, headers: { type: Array, default: () => [] } },
  setup(props, { slots }) {
    return () => h('table', [
      h('thead', [h('tr', (props.headers as Array<{ key: string; title: string }>).map((header) => h('th', { 'data-key': header.key }, header.title)))]),
      h('tbody', (props.items as LeaderboardEntry[]).map((item) =>
        h('tr', { 'data-id': item.registrationId }, (props.headers as Array<{ key: string }>).map((header) =>
          h('td', slots[`item.${header.key}`]?.({ item }) ?? '')
        ))
      )),
    ]);
  },
});

const mountTable = (entries: LeaderboardEntry[], resolutions: TiebreakerResolution[], compact = false) =>
  mount(LeaderboardTable, {
    props: { entries, loading: false, tiebreakerResolutions: resolutions, showStatus: false, compact },
    global: {
      stubs: {
        'v-data-table': VDataTableStub,
        'v-tooltip': { template: '<span><slot name="activator" :props="{}" /></span>' },
        'v-chip': { template: '<span class="chip"><slot /></span>' },
        'v-icon': true,
      },
    },
  });

const resolution = (ids: string[], tiedRank: number): TiebreakerResolution => ({
  tiedRank,
  registrationIds: ids,
  step: 'head_to_head',
  description: 'Head to head',
  resolvedOrder: ids,
} as TiebreakerResolution);

describe('LeaderboardTable (#295)', () => {
  it('uses the columns #, Participant, P, W, L, Pts, +/-', () => {
    const wrapper = mountTable([makeEntry()], []);
    const titles = wrapper.findAll('th').map((th) => th.text());

    expect(titles).toEqual(['#', 'Participant', 'P', 'W', 'L', 'Pts', '+/-']);
  });

  it('uses #, Participant, W-L, Pts on a phone', () => {
    const wrapper = mountTable([makeEntry()], [], true);

    expect(wrapper.findAll('th').map((th) => th.text())).toEqual(['#', 'Participant', 'W-L', 'Pts']);
  });

  it('shows "Tied" only on rows that share a rank with another row', () => {
    const entries = [
      makeEntry({ registrationId: 'a', participantName: 'A', rank: 1 }),
      makeEntry({ registrationId: 'b', participantName: 'B', rank: 2 }),
      makeEntry({ registrationId: 'c', participantName: 'C', rank: 3 }),
      makeEntry({ registrationId: 'd', participantName: 'D', rank: 3 }),
    ];
    // A and B were level on points but head-to-head split them: not tied.
    const wrapper = mountTable(entries, [resolution(['a', 'b'], 1), { ...resolution(['c', 'd'], 3), step: 'equal' }]);

    const tiedRows = wrapper.findAll('tbody tr').filter((row) => row.text().includes('Tied'));
    expect(tiedRows.map((row) => row.attributes('data-id'))).toEqual(['c', 'd']);
  });

  it('marks eliminated players with "Out" in words', () => {
    const wrapper = mountTable([makeEntry({ eliminated: true })], []);

    expect(wrapper.text()).toContain('Out');
  });
});
