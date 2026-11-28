// Schedule feed links (#230): the public iCal and CSV feed URLs, and the "Subscribe (iCal)" / "Download CSV" links on
// the organizer's Overlay Links page, for the whole tournament and each court.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive } from 'vue';
import { publicScheduleFeedUrl, toWebcalUrl } from '@/services/publicReadModels';

const tournamentStore = reactive({
  currentTournament: { id: 't1', name: 'Spring Open', slug: 'spring-open' } as { id: string; name: string; slug?: string },
  courts: [
    { id: 'court-1', name: 'Court 1' },
    { id: 'court-2', name: 'Court 2' },
  ],
  categories: [] as { id: string }[],
  fetchTournament: vi.fn(async () => undefined),
  subscribeTournament: vi.fn(),
  unsubscribeAll: vi.fn(),
});

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { tournamentId: 't1' }, query: {}, path: '/tournaments/t1/overlay-links' }),
}));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => tournamentStore }));
vi.mock('@/stores/matches', () => ({ useMatchStore: () => ({ matches: [], subscribeAllMatches: vi.fn(), unsubscribeAll: vi.fn() }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: vi.fn() }) }));

const mountView = async () => {
  const { default: OverlayLinksView } = await import('@/features/overlay/views/OverlayLinksView.vue');
  const wrapper = mount(OverlayLinksView);
  await flushPromises();
  return wrapper;
};

describe('public schedule feed URLs', () => {
  it('names the tournament feed and a court feed under /public, and maps http(s) to webcal', () => {
    const ics = publicScheduleFeedUrl('spring-open', 'ics');
    expect(ics).toMatch(/^https?:\/\/[^/]+\/v1\/public\/tournaments\/spring-open\/schedule\.ics$/);
    expect(publicScheduleFeedUrl('spring-open', 'csv', 'court-1')).toMatch(/\/v1\/public\/tournaments\/spring-open\/schedule\.csv\?courtId=court-1$/);
    expect(toWebcalUrl('https://courtmastr.app/v1/public/tournaments/x/schedule.ics')).toBe('webcal://courtmastr.app/v1/public/tournaments/x/schedule.ics');
    expect(toWebcalUrl('http://localhost:3000/v1/x.ics')).toBe('webcal://localhost:3000/v1/x.ics');
  });
});

describe('OverlayLinksView schedule feeds', () => {
  beforeEach(() => {
    tournamentStore.currentTournament = { id: 't1', name: 'Spring Open', slug: 'spring-open' };
  });

  it('offers Subscribe (iCal) and Download CSV for the tournament and each court', async () => {
    const wrapper = await mountView();
    const card = wrapper.get('[data-testid="schedule-feeds"]');
    for (const [key, courtId] of [['all', undefined], ['court-1', 'court-1'], ['court-2', 'court-2']] as const) {
      const row = card.get(`[data-testid="schedule-feed-${key}"]`);
      const links = row.findAll('[href]').map((el) => el.attributes('href'));
      expect(links).toContain(toWebcalUrl(publicScheduleFeedUrl('spring-open', 'ics', courtId)));
      expect(links).toContain(publicScheduleFeedUrl('spring-open', 'csv', courtId));
      expect(row.text()).toContain('Subscribe (iCal)');
      expect(row.text()).toContain('Download CSV');
    }
    expect(card.get('[data-testid="schedule-feed-court-2"]').text()).toContain('Court 2');
  });

  it('explains that the feeds need a public link when the tournament has no slug', async () => {
    tournamentStore.currentTournament = { id: 't1', name: 'Spring Open' };
    const wrapper = await mountView();
    const card = wrapper.get('[data-testid="schedule-feeds"]');
    expect(card.findAll('[data-testid^="schedule-feed-"]')).toHaveLength(0);
    expect(card.text()).toContain('appear once the tournament has a public link');
  });
});
