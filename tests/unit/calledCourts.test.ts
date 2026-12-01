// Spec 02 section 4.5: the next-up board's called-court cards.
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import type { PublicCourt } from '@/stores/publicTournament';
import { calledAgoLabel, calledCourtCards, wallClock } from '@/features/public/utils/calledCourts';
import CalledCourtsPanel from '@/features/public/components/CalledCourtsPanel.vue';

const court = (id: string, number: number, onDeck: Partial<NonNullable<PublicCourt['onDeckMatch']>> | null, calledAt: string | null = null): PublicCourt =>
  ({
    id,
    name: `Court ${number}`,
    number,
    status: 'in_use',
    onDeckMatch: onDeck ? { id: `m-${id}`, player1: 'Pat', player2: 'Lee', status: 'scheduled', categoryName: "Men's Singles", ...onDeck } : null,
    calledAt,
  }) as unknown as PublicCourt;

describe('calledCourtCards', () => {
  it('lists courts with a called match, in court order, with names', () => {
    const cards = calledCourtCards([court('c3', 3, {}, '2026-12-01T10:00:00Z'), court('c1', 1, { player1: 'Quinn', player2: 'Rae' }), court('c2', 2, null)]);
    expect(cards.map((c) => c.courtName)).toEqual(['Court 1', 'Court 3']);
    expect(cards[0]).toMatchObject({ side1: 'Quinn', side2: 'Rae', calledAt: null });
    expect(cards[1].calledAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });

  it('names a placeholder side "To be decided"', () => {
    expect(calledCourtCards([court('c1', 1, { player1: 'TBD' })])[0].side1).toBe('To be decided');
  });
});

describe('labels', () => {
  const at = new Date('2026-12-01T10:00:00Z');
  it('reads minutes since the call', () => {
    expect(calledAgoLabel(at, at.getTime() + 30_000)).toBe('Called just now');
    expect(calledAgoLabel(at, at.getTime() + 61_000)).toBe('Called 1 min ago');
    expect(calledAgoLabel(at, at.getTime() + 12 * 60_000)).toBe('Called 12 min ago');
    expect(calledAgoLabel(null, 0)).toBe('Called');
  });

  it('wall clock is HH:mm', () => {
    expect(wallClock(at.getTime())).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe('CalledCourtsPanel', () => {
  it('shows "Report to" cards and hides itself when no court is called', () => {
    const wrapper = mount(CalledCourtsPanel, { props: { courts: [court('c1', 1, {})] } });
    expect(wrapper.find('[data-testid="called-court-c1"]').text()).toContain('Report to Court 1');
    expect(wrapper.text()).toContain('Pat vs Lee');
    expect(mount(CalledCourtsPanel, { props: { courts: [court('c2', 2, null)] } }).find('[data-testid="called-courts"]').exists()).toBe(false);
  });

});
