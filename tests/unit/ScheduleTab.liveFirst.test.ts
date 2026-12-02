import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ScheduleTab from '@/features/public/components/snapshot/ScheduleTab.vue';
import type { MatchSnapshot } from '@/types';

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

const stubs = { 'v-icon': { template: '<i><slot /></i>' }, 'v-row': { template: '<div><slot /></div>' }, 'v-col': { template: '<div><slot /></div>' } };
const at = (h: number): string => new Date(2026, 10, 28, h, 0).toISOString();
const match = (id: string, overrides: Partial<MatchSnapshot>): MatchSnapshot => ({
  id, player1: `${id} A`, player2: `${id} B`, status: 'upcoming', round: 'Round 1', ...overrides,
});

describe('ScheduleTab live first (redesign PR 6)', () => {
  it('lists the live match first in its day, with a ScoreLine, and upcoming time and court on the right', () => {
    const wrapper = mount(ScheduleTab, {
      props: {
        matches: [
          match('done', { status: 'completed', time: at(9), score: '21-10, 21-12' }),
          match('next', { time: at(11), court: 'Court 2' }),
          match('live', { status: 'in_progress', time: at(10), court: 'Court 1', score: '21-18, 7-5', servingSide: 'participant2' }),
        ],
      },
      global: { stubs },
    });

    const cards = wrapper.findAll('[data-testid="schedule-match-card"]');
    expect(cards.map((c) => c.attributes('aria-label')?.split(' versus ')[0])).toEqual(['live A', 'next A', 'done A']);

    const live = cards[0];
    expect(live.find('[data-testid="score-line"]').exists()).toBe(true);
    expect(live.text()).toContain('Court 1');
    expect(live.text()).toContain('LIVE');
    // The server dot sits on the serving side's row only.
    expect(live.findAll('.score-line__serve--on')).toHaveLength(1);
    expect(live.find('[aria-label="Serving"]').exists()).toBe(true);

    const when = cards[1].get('[data-testid="schedule-match-when"]');
    expect(when.text()).toBe('11:00 AM · Court 2');
    expect(cards[1].find('.match-card__line time').exists()).toBe(false);

    expect(cards[2].find('[data-testid="score-line"]').exists()).toBe(false);
    expect(cards[2].find('[data-testid="score-row-1"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('shows game 1 at 0-0 for a live match with no points yet', () => {
    const wrapper = mount(ScheduleTab, {
      props: { matches: [match('live', { status: 'in_progress', court: 'Court 1' })] },
      global: { stubs },
    });
    expect(wrapper.get('[data-testid="score-line"]').text()).toContain('Game 1 pts');
    expect(wrapper.findAll('.score-line__serve--on')).toHaveLength(0);
    wrapper.unmount();
  });
});
