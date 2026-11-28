import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ScheduleTab from '@/features/public/components/snapshot/ScheduleTab.vue';
import BracketTab from '@/features/public/components/snapshot/BracketTab.vue';
import { formatMatchDateTime, formatMatchDay, formatMatchTime } from '@/utils/dateTime';
import { matchAriaLabel, scoreGames, sideName, winningSide } from '@/features/public/utils/publicMatch';
import { bracketSlotLabels, inPairs, treeRounds } from '@/features/public/utils/bracketRounds';
import { publicPageQuery, keepsLegacyView } from '@/router/publicRedirect';
import type { BracketRound, MatchSnapshot } from '@/types';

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

const ISO_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

const local = (y: number, mo: number, d: number, h: number, mi: number): Date => new Date(y, mo - 1, d, h, mi);

describe('dateTime (rule R1)', () => {
  it('formats times and days in the viewer time zone, without seconds or ISO', () => {
    const date = local(2026, 11, 28, 14, 36);
    const now = local(2026, 6, 1, 9, 0);
    expect(formatMatchTime(date.toISOString())).toBe('2:36 PM');
    expect(formatMatchDay(date.toISOString(), 'en', now)).toBe('Sat 28 Nov');
    expect(formatMatchDateTime(date.toISOString(), 'en', now)).toBe('Sat 28 Nov, 2:36 PM');
  });

  it('adds the year only when it is not the current year, and returns empty for no date', () => {
    expect(formatMatchDay(local(2027, 1, 8, 18, 0), 'en', local(2026, 11, 28, 9, 0))).toBe('Fri 8 Jan 2027');
    expect(formatMatchTime(undefined)).toBe('');
    expect(formatMatchTime('not a date')).toBe('');
  });
});

describe('scoreline helpers', () => {
  it('reads game scores and the winning side', () => {
    expect(scoreGames('21-18, 11-21, 21-9')).toEqual([[21, 18], [11, 21], [21, 9]]);
    expect(winningSide({ status: 'completed', score: '21-18, 11-21, 21-9' })).toBe(1);
    expect(winningSide({ status: 'completed', score: '18-21, 9-21' })).toBe(2);
    expect(winningSide({ status: 'in_progress', score: '21-18' })).toBeUndefined();
    expect(winningSide({ status: 'completed', winnerSide: 2, score: '21-18' })).toBe(2);
  });

  it('names placeholders "To be decided" and builds the card label', () => {
    expect(sideName('TBD')).toBe('To be decided');
    expect(matchAriaLabel({ player1: 'Liam Novak', player2: 'Mateo Kowalski', status: 'in_progress', score: '21-18, 11-9' }))
      .toBe('Liam Novak versus Mateo Kowalski, Live, 21-18, 11-9');
  });
});

const match = (overrides: Partial<MatchSnapshot> = {}): MatchSnapshot => ({
  id: 'm1',
  player1: 'Liam Novak',
  player2: 'Mateo Kowalski',
  status: 'completed',
  score: '21-18, 21-9',
  round: 'Round 2',
  ...overrides,
});

describe('ScheduleTab match card (#283)', () => {
  it('shows local times, never ISO, and a scoreline with the winner marked', () => {
    const time = local(2026, 11, 28, 14, 36).toISOString();
    const wrapper = mount(ScheduleTab, {
      props: { matches: [match({ time, winnerSide: 1 })] },
      global: { stubs: { 'v-icon': { template: '<i><slot /></i>' }, 'v-row': { template: '<div><slot /></div>' }, 'v-col': { template: '<div><slot /></div>' } } },
    });

    expect(wrapper.text()).not.toMatch(ISO_PATTERN);
    expect(wrapper.find('[data-testid="schedule-day-header"]').text()).toBe(formatMatchDay(time));
    expect(wrapper.find('time').attributes('datetime')).toBe(time);
    expect(wrapper.find('time').text()).toBe('2:36 PM');
    expect(wrapper.text()).toContain('Final');
    expect(wrapper.text()).not.toContain('DONE');
    expect(wrapper.text()).not.toMatch(/\bVS\b/);
    expect(wrapper.find('[data-testid="score-row-1"]').classes()).toContain('score-row--won');
    expect(wrapper.find('[data-testid="score-row-2"]').classes()).toContain('score-row--lost');
    expect(wrapper.find('[data-testid="schedule-match-card"]').attributes('aria-label')).toBe('Liam Novak versus Mateo Kowalski, Final, 21-18, 21-9');
    wrapper.unmount();
  });

  it('explains the empty schedule while registration is open (#292)', () => {
    const wrapper = mount(ScheduleTab, {
      props: { matches: [], registrationOpen: true },
      global: { stubs: { 'v-icon': true } },
    });
    expect(wrapper.text()).toContain('Draw and schedule come later');
    expect(wrapper.text()).toContain('Times are published after registration closes.');
    wrapper.unmount();
  });
});

const round = (label: string, count: number): BracketRound => ({
  label,
  matches: Array.from({ length: count }, (_, i) => match({ id: `${label}-${i}`, status: 'upcoming', score: undefined })),
});

describe('bracket tree (#284)', () => {
  it('names main-draw rounds by size and joins rounds that halve', () => {
    const rounds = treeRounds([round('Round 1', 4), round('Round 2', 2), round('Round 3', 1)]);
    expect(rounds.map((r) => r.title)).toEqual(['Quarter-finals', 'Semi-finals', 'Final']);
    expect(rounds.map((r) => r.short)).toEqual(['QF', 'SF', 'Final']);
    expect(rounds.map((r) => r.feedsNext)).toEqual([true, true, false]);
    expect(treeRounds([round('Losers round 1', 2)])[0].title).toBe('Losers round 1');
    expect(inPairs([1, 2, 3])).toEqual([[1, 2], [3]]);
  });

  it('renders an 8-draw as three connected columns with section headings', () => {
    const wrapper = mount(BracketTab, {
      props: { bracket: { rounds: [round('Round 1', 4), round('Round 2', 2), round('Round 3', 1)] } },
      global: { stubs: { 'v-icon': true, 'v-chip-group': { template: '<div><slot /></div>' }, 'v-chip': { template: '<button><slot /></button>' } } },
    });

    const sections = wrapper.findAll('[data-testid="bracket-round"]');
    expect(sections).toHaveLength(3);
    expect(sections.map((s) => s.find('h3').text())).toEqual(['Quarter-finals', 'Semi-finals', 'Final']);
    expect(wrapper.findAll('.bracket-pair--join')).toHaveLength(3);
    expect(wrapper.findAll('[data-testid="bracket-box"]')).toHaveLength(7);
    wrapper.unmount();
  });

  // #284 (item 8 point 3): byes and empty slots carry their label, in the boxes and in their aria-labels.
  const tbd = (id: string, matchNumber: number): MatchSnapshot =>
    match({ id, player1: 'TBD', player2: 'TBD', status: 'upcoming', score: undefined, matchNumber });
  const sixDraw = (): BracketRound[] => [
    {
      label: 'Round 1',
      matches: [
        match({ id: 'q1', player1: 'Ana Silva', player2: 'TBD', status: 'completed', score: undefined, winnerSide: 1, bye: true, matchNumber: 1 }),
        match({ id: 'q2', player1: 'Ben Ito', player2: 'Cai Wen', status: 'upcoming', score: undefined, matchNumber: 2 }),
        match({ id: 'q3', player1: 'Dev Rao', player2: 'Eli Moss', status: 'completed', score: '21-10, 21-12', winnerSide: 1, matchNumber: 3 }),
        match({ id: 'q4', player1: 'TBD', player2: 'Finn Holt', status: 'completed', score: undefined, winnerSide: 2, bye: true, matchNumber: 4 }),
      ],
    },
    {
      label: 'Round 2',
      matches: [
        match({ id: 's1', player1: 'Ana Silva', player2: 'TBD', status: 'upcoming', score: undefined, matchNumber: 1 }),
        match({ id: 's2', player1: 'Dev Rao', player2: 'Finn Holt', status: 'upcoming', score: undefined, matchNumber: 2 }),
      ],
    },
    { label: 'Round 3', matches: [tbd('f1', 1)] },
    { label: 'Grand final', matches: [tbd('t1', 1)] },
  ];

  it('labels byes, feeder slots and the third-place match from the bracket structure', () => {
    const rounds = treeRounds(sixDraw());
    expect(rounds.map((r) => r.title)).toEqual(['Quarter-finals', 'Semi-finals', 'Final', 'Third place']);
    const labels = bracketSlotLabels(rounds);
    expect(labels.get('q1')).toEqual({ 2: 'Bye' });
    expect(labels.get('q4')).toEqual({ 1: 'Bye' });
    expect(labels.get('s1')).toEqual({ 2: 'Winner of QF2' });
    expect(labels.has('s2')).toBe(false);
    expect(labels.get('f1')).toEqual({ 1: 'Winner of SF1', 2: 'Winner of SF2' });
    expect(labels.get('t1')).toEqual({ 1: 'Loser of SF1', 2: 'Loser of SF2' });
  });

  it('names a feeder of a round without a short name by round and match ("R1 M3")', () => {
    const big = treeRounds([
      { label: 'Round 1', matches: Array.from({ length: 32 }, (_, i) => tbd(`r1-${i}`, i + 1)) },
      { label: 'Round 2', matches: Array.from({ length: 16 }, (_, i) => tbd(`r2-${i}`, i + 1)) },
    ]);
    expect(bracketSlotLabels(big).get('r2-1')).toEqual({ 1: 'Winner of R1 M3', 2: 'Winner of R1 M4' });
  });

  it('leaves the losers bracket and the grand final of a double elimination "To be decided"', () => {
    const labels = bracketSlotLabels(
      treeRounds([
        { label: 'Round 1', matches: [tbd('w1', 1), tbd('w2', 2)] },
        { label: 'Round 2', matches: [tbd('w3', 1)] },
        { label: 'Losers round 1', matches: [tbd('l1', 1)] },
        { label: 'Grand final', matches: [tbd('g1', 1)] },
      ]),
    );
    expect(labels.get('w3')).toEqual({ 1: 'Winner of SF1', 2: 'Winner of SF2' });
    expect(labels.has('l1')).toBe(false);
    expect(labels.has('g1')).toBe(false);
  });

  it('renders "Bye" at 60% opacity without a loss, "Winner of QF2" in the slot, and reads both in the aria-label', () => {
    const wrapper = mount(BracketTab, {
      props: { bracket: { rounds: sixDraw() } },
      global: { stubs: { 'v-icon': true, 'v-chip-group': { template: '<div><slot /></div>' }, 'v-chip': { template: '<button><slot /></button>' } } },
    });

    const boxes = wrapper.findAll('[data-testid="bracket-box"]');
    const bye = boxes[0];
    expect(bye.attributes('aria-label')).toBe('Ana Silva versus Bye');
    expect(bye.find('.bracket-box__status').exists()).toBe(false);
    const byeSlot = bye.find('[data-testid="score-row-slot-2"]');
    expect(byeSlot.text()).toBe('Bye');
    expect(byeSlot.classes()).toContain('score-row__name--placeholder');
    expect(bye.find('[data-testid="score-row-2"]').classes()).not.toContain('score-row--lost');

    const semi = boxes[4];
    expect(semi.find('[data-testid="score-row-slot-2"]').text()).toBe('Winner of QF2');
    expect(semi.attributes('aria-label')).toBe('Ana Silva versus Winner of QF2, Upcoming');
    expect(boxes[6].attributes('aria-label')).toBe('Winner of SF1 versus Winner of SF2, Upcoming');
    expect(boxes[7].attributes('aria-label')).toBe('Loser of SF1 versus Loser of SF2, Upcoming');
    wrapper.unmount();
  });

  it('says "To be decided" for an empty slot whose feeder is unknown', () => {
    expect(matchAriaLabel(match({ player1: 'TBD', player2: 'Liam Novak', status: 'upcoming', score: undefined }))).toBe(
      'To be decided versus Liam Novak, Upcoming',
    );
  });

  it('says the knockout draw is not made yet for a pool division without a bracket', () => {
    const wrapper = mount(BracketTab, { props: { bracket: undefined, hasPools: true }, global: { stubs: { 'v-icon': true } } });
    expect(wrapper.text()).toContain('Knockout draw not made yet');
    expect(wrapper.text()).toContain('The bracket appears when pool play finishes.');
    wrapper.unmount();
  });
});

describe('legacy public page redirects (#297)', () => {
  it('maps a legacy link to the tab and division of /t/<slug>', () => {
    expect(publicPageQuery('bracket', { category: 'cat-1' })).toEqual({ tab: 'bracket', category: 'cat-1' });
    expect(publicPageQuery('schedule', { category: 'all' })).toEqual({});
    expect(publicPageQuery(null, {})).toEqual({});
  });

  it('keeps the venue-screen variants on their own views', () => {
    expect(keepsLegacyView({ query: { view: 'display' } })).toBe(true);
    expect(keepsLegacyView({ query: { embed: 'true' } })).toBe(true);
    expect(keepsLegacyView({ query: {} })).toBe(false);
  });
});
