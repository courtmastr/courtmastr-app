import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import StandingsTab from '@/features/public/components/snapshot/StandingsTab.vue';
import PoolsTab from '@/features/public/components/snapshot/PoolsTab.vue';
import type { PlayerStanding, PoolSnapshot } from '@/types';

vi.mock('gsap', () => ({
  gsap: {
    from: vi.fn(),
    matchMedia: vi.fn(() => ({ add: vi.fn() })),
    context: vi.fn((callback: () => void) => {
      callback();
      return { revert: vi.fn() };
    }),
  },
}));

const makeStanding = (rank: number, overrides: Partial<PlayerStanding> = {}): PlayerStanding => ({
  rank,
  name: `Player ${rank}`,
  mp: 7 - rank,
  wins: 4 - rank,
  losses: rank - 1,
  setWins: 8 - rank,
  setLosses: rank,
  ptsFor: 100,
  ptsAgainst: 80,
  pointsDiff: 20 - rank * 5,
  ...overrides,
});

// Design review item 9: real tables, "Pts" instead of "MP", snapshot order on both tabs, "=" for shared ranks.
describe('StandingsTab table semantics', () => {
  it('renders a real table with column headers', () => {
    const wrapper = mount(StandingsTab, {
      props: { standings: [makeStanding(1), makeStanding(2), makeStanding(3)] },
      global: { stubs: { 'v-icon': true } },
    });

    expect(wrapper.findAll('table')).toHaveLength(1);
    expect(wrapper.findAll('tbody tr')).toHaveLength(3);
    const headers = wrapper.findAll('th[scope="col"]').map((h) => h.text());
    expect(headers).toContain('Pts');
    expect(headers).toContain('P');
    expect(headers).not.toContain('MP');
    expect(wrapper.find('[data-testid="standings-footnote"]').text()).toContain('Pts: 2 for a win, 1 for a loss played.');
    wrapper.unmount();
  });

  it('marks rows level on every tie-break with "=" and no top-row highlight', () => {
    // The server marks rows level on every tie-break (head-to-head included) with the rank they share (#285).
    const level = { mp: 3, wins: 1, losses: 1, setWins: 2, setLosses: 2, pointsDiff: 0, sharedRank: 1 };
    const wrapper = mount(StandingsTab, {
      props: { standings: [makeStanding(1, level), makeStanding(2, level)] },
      global: { stubs: { 'v-icon': true } },
    });

    const ranks = wrapper.findAll('tbody tr td:first-child').map((c) => c.text());
    expect(ranks).toEqual(['=1', '=1']);
    expect(wrapper.find('.s-row--top').exists()).toBe(false);
    expect(wrapper.find('[data-testid="standings-footnote"]').text()).toContain('= Level on all tie-breaks.');
    wrapper.unmount();
  });

  it('#285: rows with equal columns that head-to-head separated keep their own ranks (no "=")', () => {
    const level = { mp: 3, wins: 1, losses: 1, setWins: 2, setLosses: 2, pointsDiff: 0 };
    const wrapper = mount(StandingsTab, {
      props: { standings: [makeStanding(1, level), makeStanding(2, level)] },
      global: { stubs: { 'v-icon': true } },
    });

    expect(wrapper.findAll('tbody tr td:first-child').map((c) => c.text())).toEqual(['1', '2']);
    expect(wrapper.find('[data-testid="standings-footnote"]').text()).not.toContain('= Level on all tie-breaks.');
    wrapper.unmount();
  });

  it('shows a message instead of a table of zeros before the first result', () => {
    const zero = { mp: 0, wins: 0, losses: 0, setWins: 0, setLosses: 0, ptsFor: 0, ptsAgainst: 0, pointsDiff: 0 };
    const wrapper = mount(StandingsTab, {
      props: { standings: [makeStanding(1, zero), makeStanding(2, zero)] },
      global: { stubs: { 'v-icon': true } },
    });

    expect(wrapper.find('table').exists()).toBe(false);
    expect(wrapper.text()).toContain('Standings appear after the first results.');
    wrapper.unmount();
  });

  it('shows provisional pools as "In play" without medal colours', () => {
    const wrapper = mount(StandingsTab, {
      props: { standings: [makeStanding(1, { poolLabel: 'Pool A' }), makeStanding(2, { poolLabel: 'Pool A' })], provisional: ['Pool A'] },
      global: { stubs: { 'v-icon': true } },
    });

    expect(wrapper.find('[data-testid="standings-in-play"]').exists()).toBe(true);
    expect(wrapper.find('.s-col--gold').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('PoolsTab', () => {
  it('shows the snapshot ranking of each pool, in the same order as the Standings tab', () => {
    const pools: PoolSnapshot[] = [
      {
        label: 'Pool B',
        matches: [
          { id: 'm1', player1: 'Rohan Lim', player2: 'Ana Ruiz', status: 'completed', score: '21-18', winnerSide: 1 },
          { id: 'm2', player1: 'Ana Ruiz', player2: 'Kai Chen', status: 'completed', score: '21-19', winnerSide: 1 },
        ],
      },
    ];
    // The snapshot ranks Rohan (+6) above the players on -2, whatever a local recount would say.
    const standings: PlayerStanding[] = [
      makeStanding(1, { name: 'Rohan Lim', poolLabel: 'Pool B', mp: 3, wins: 1, losses: 0, setWins: 1, setLosses: 0, pointsDiff: 6 }),
      makeStanding(2, { name: 'Ana Ruiz', poolLabel: 'Pool B', mp: 3, wins: 1, losses: 1, setWins: 1, setLosses: 1, pointsDiff: -2 }),
      makeStanding(3, { name: 'Kai Chen', poolLabel: 'Pool B', mp: 1, wins: 0, losses: 1, setWins: 0, setLosses: 1, pointsDiff: -2 }),
    ];
    const pool = mount(PoolsTab, { props: { pools, standings }, global: { stubs: { 'v-icon': true } } });
    const table = mount(StandingsTab, { props: { standings }, global: { stubs: { 'v-icon': true } } });

    const poolOrder = pool.findAll('tbody tr td:nth-child(2)').map((c) => c.text());
    const tableOrder = table.findAll('tbody tr td:nth-child(2)').map((c) => c.text());
    expect(poolOrder).toEqual(['Rohan Lim', 'Ana Ruiz', 'Kai Chen']);
    expect(poolOrder).toEqual(tableOrder);
    expect(pool.find('table').attributes('aria-label')).toBe('Pool B standings');
    expect(pool.findAll('th[scope="col"]')).toHaveLength(5);
    pool.unmount();
    table.unmount();
  });

  it('marks a pool with matches left as "In play"', () => {
    const pools: PoolSnapshot[] = [{ label: 'Pool A', matches: [{ id: 'm1', player1: 'A', player2: 'B', status: 'upcoming' }] }];
    const wrapper = mount(PoolsTab, { props: { pools, standings: [] }, global: { stubs: { 'v-icon': true } } });
    expect(wrapper.find('[data-testid="pool-in-play"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
