import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import PublicPageHeader from '@/features/public/components/snapshot/PublicPageHeader.vue';

// Redesign PR 6: the club's mark and name lead the public tournament header; initials stand in for a missing logo.
vi.mock('gsap', () => ({
  gsap: {
    context: (fn: () => void) => { fn(); return { revert: vi.fn() }; },
    timeline: () => { const tl = { from: () => tl }; return tl; },
    matchMedia: () => ({ add: vi.fn() }),
  },
}));

const meta = { tournamentId: 't1', name: 'Spring Open', startDate: '2027-04-10T15:00:00.000Z', endDate: '2027-04-11T23:00:00.000Z', location: 'Main Hall', updatedAt: '2027-04-10T15:00:00.000Z', pushedBy: '' };
const mountHeader = (org: { name: string; slug: string; logoUrl?: string | null } | null) => mount(PublicPageHeader, {
  props: { meta: meta as never, org },
  global: { stubs: { 'router-link': { props: ['to'], template: '<a :href="to" v-bind="$attrs"><slot /></a>' }, 'v-icon': true, 'v-btn': true } },
});

describe('PublicPageHeader club mark', () => {
  it('shows the club logo and name, linking to the club home', () => {
    const club = mountHeader({ name: 'Lakeside Badminton Club', slug: 'lakeside', logoUrl: 'https://cdn.example/l.png' }).find('[data-testid="public-club"]');
    expect(club.attributes('href')).toBe('/lakeside');
    expect(club.text()).toContain('Lakeside Badminton Club');
    expect(club.find('img').attributes('src')).toBe('https://cdn.example/l.png');
  });

  it('falls back to initials without a logo, and shows no club row without a club', () => {
    expect(mountHeader({ name: 'Lakeside Badminton Club', slug: 'lakeside' }).find('.pub-header__club-mark--initials').text()).toBe('LB');
    expect(mountHeader(null).find('[data-testid="public-club"]').exists()).toBe(false);
  });
});
