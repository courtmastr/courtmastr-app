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

const makeStanding = (rank: number): PlayerStanding => ({
  rank,
  name: `Player ${rank}`,
  mp: 3,
  wins: 2,
  losses: 1,
  setWins: 4,
  setLosses: 2,
  ptsFor: 100,
  ptsAgainst: 80,
  pointsDiff: 20,
});

describe('StandingsTab table semantics', () => {
  it('exposes table, row, columnheader and cell roles', () => {
    const wrapper = mount(StandingsTab, {
      props: { standings: [makeStanding(1), makeStanding(2), makeStanding(3)] },
      global: { stubs: { 'v-icon': true } },
    });

    expect(wrapper.findAll('[role="table"]')).toHaveLength(1);
    expect(wrapper.findAll('[role="row"]')).toHaveLength(4);
    expect(wrapper.findAll('[role="columnheader"]')).toHaveLength(7);
    expect(wrapper.findAll('[role="cell"]')).toHaveLength(21);
    wrapper.unmount();
  });
});

describe('PoolsTab table semantics', () => {
  it('exposes table, row, columnheader and cell roles for a pool', () => {
    const pools: PoolSnapshot[] = [
      {
        label: 'Pool A',
        matches: [
          { id: 'm1', player1: 'Team 1', player2: 'Team 2', status: 'completed', score: '21-10', winnerSide: 1 },
        ],
      },
    ];
    const wrapper = mount(PoolsTab, {
      props: { pools },
      global: { stubs: { 'v-icon': true } },
    });

    const table = wrapper.find('[role="table"]');
    expect(wrapper.findAll('[role="table"]')).toHaveLength(1);
    expect(table.attributes('aria-label')).toBe('Pool A standings');
    expect(wrapper.findAll('[role="row"]')).toHaveLength(3);
    expect(wrapper.findAll('[role="columnheader"]')).toHaveLength(5);
    expect(wrapper.findAll('[role="cell"]')).toHaveLength(10);
    wrapper.unmount();
  });
});
