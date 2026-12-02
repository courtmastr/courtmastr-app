import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import MatchScoreRows from '@/features/public/components/snapshot/MatchScoreRows.vue';
import PoolsTab from '@/features/public/components/snapshot/PoolsTab.vue';
import type { MatchSnapshot, PoolSnapshot } from '@/types';

// QA-21: a finished pool showed standings only, while the Schedule tab showed the game scores.
const stubs = { 'v-icon': true };

const done1: MatchSnapshot = {
  id: 'm1', player1: 'Rohan Lim', player2: 'Ana Ruiz', status: 'completed', score: '21-12, 21-13', winnerSide: 1,
  time: '2026-12-01T09:00:00Z', endTime: '2026-12-01T09:25:00Z',
};
const done2: MatchSnapshot = {
  id: 'm2', player1: 'Ana Ruiz', player2: 'Kai Chen', status: 'completed', score: '21-18, 17-21, 21-15', winnerSide: 1,
  time: '2026-12-01T10:00:00Z', endTime: '2026-12-01T10:40:00Z',
};
const live: MatchSnapshot = { id: 'm3', player1: 'Rohan Lim', player2: 'Kai Chen', status: 'in_progress', score: '11-7' };
const upcoming: MatchSnapshot = { id: 'm4', player1: 'Kai Chen', player2: 'Dev Rao', status: 'upcoming' };

const mountPools = (matches: MatchSnapshot[]) => {
  const pools: PoolSnapshot[] = [{ label: 'Pool A', matches }];
  return mount(PoolsTab, { props: { pools, standings: [] }, global: { stubs } });
};

describe('PoolsTab results (QA-21)', () => {
  it('lists every completed pool match with the game scores the Schedule tab shows', () => {
    const wrapper = mountPools([done1, done2, upcoming]);
    const results = wrapper.findAll('[data-testid="pool-result"]');
    expect(results).toHaveLength(2);

    for (const match of [done1, done2]) {
      // The Schedule tab renders a match with the same MatchScoreRows component.
      const schedule = mount(MatchScoreRows, { props: { match }, global: { stubs } });
      const pool = results.find((r) => r.attributes('aria-label')?.includes(match.score ?? ''));
      expect(pool, match.id).toBeDefined();
      const rowsOf = (w: { findAll: (sel: string) => { text: () => string; classes: () => string[] }[] }): string[] =>
        w.findAll('.score-row').map((r) => `${r.classes().join(' ')}|${r.text()}`);
      expect(pool ? rowsOf(pool) : []).toEqual(rowsOf(schedule));
      expect(rowsOf(schedule)).toHaveLength(2);
      schedule.unmount();
    }
    wrapper.unmount();
  });

  it('puts a match in play first with a Live marker, then finished matches newest first', () => {
    const wrapper = mountPools([done1, done2, live]);
    const labels = wrapper.findAll('[data-testid="pool-result"]').map((r) => r.attributes('aria-label'));
    expect(labels[0]).toContain('Rohan Lim versus Kai Chen');
    expect(labels[1]).toContain('21-18, 17-21, 21-15');
    expect(labels[2]).toContain('21-12, 21-13');
    expect(wrapper.findAll('[data-testid="pool-result-live"]')).toHaveLength(1);
    wrapper.unmount();
  });

  it('keeps the Upcoming list and shows no Results block before any match starts', () => {
    const wrapper = mountPools([upcoming]);
    expect(wrapper.find('[data-testid="pool-results"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Upcoming');
    wrapper.unmount();
  });
});
