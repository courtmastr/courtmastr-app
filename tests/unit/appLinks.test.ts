// QR app links: organizer codes are clamped to the API's limits, the print sheet escapes names, and the /l/:code
// page offers the app plus the right web step (court scorer PIN or self check-in), or a plain expired message.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

const routeState = vi.hoisted(() => ({ params: { code: '' } as Record<string, string> }));
vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({
    resolve: (to: { name: string; params: Record<string, string> }) => ({ href: `/${to.name}/${Object.values(to.params).join('/')}` }),
  }),
}));

import {
  createCourtScorerLink,
  createVenueCheckInCode,
  isAppLinkCode,
  openInAppUrl,
  qrSheetHtml,
} from '@/services/appLinks';
import AppLinkView from '@/features/applinks/views/AppLinkView.vue';

const CODE = 'cml1.eyJrIjoiYyJ9.c2lnbmF0dXJlLXNpZw';

const link = (kind: 'court_scorer' | 'venue_check_in') => ({
  kind,
  tournamentId: 't1',
  slug: 'spring-open',
  tournamentName: 'Spring Open',
  courtId: kind === 'court_scorer' ? 'c2' : null,
  courtName: kind === 'court_scorer' ? 'Court 2' : null,
  expiresAt: '2026-12-04T07:00:00.000Z',
});

const Btn = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], default: undefined }, href: { type: String, default: undefined } },
  emits: ['click'],
  template: '<a v-bind="$attrs" :href="href" :data-to="to ? JSON.stringify(to) : undefined" @click="$emit(\'click\')"><slot /></a>',
});
const Pass = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot /></div>' });

const mountView = () =>
  mount(AppLinkView, {
    global: {
      stubs: {
        'v-container': Pass, 'v-card': Pass, 'v-card-title': Pass, 'v-card-subtitle': Pass, 'v-card-text': Pass,
        'v-card-actions': Pass, 'v-progress-circular': Pass, 'v-btn': Btn,
      },
    },
  });

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset());
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('app link service', () => {
  it('clamps venue codes to 72 hours and court links to 168', async () => {
    api.POST.mockResolvedValue(apiOk({ kind: 'venue_check_in', code: CODE, url: `https://x/l/${CODE}`, tournamentId: 't1', courtId: null, expiresAt: '2026-12-04T07:00:00Z' }, 201));
    await createVenueCheckInCode('t1', 500);
    expect(api.POST).toHaveBeenLastCalledWith('/tournaments/{tournamentId}/venue-check-in-codes', { params: { path: { tournamentId: 't1' } }, body: { validHours: 72 } });
    await createCourtScorerLink('t1', 'c1', 1000);
    expect(api.POST).toHaveBeenLastCalledWith('/tournaments/{tournamentId}/courts/{courtId}/scorer-links', { params: { path: { tournamentId: 't1', courtId: 'c1' } }, body: { validHours: 168 } });
    await createCourtScorerLink('t1', 'c1', 0);
    expect(api.POST.mock.lastCall?.[1].body).toEqual({ validHours: 1 });
  });

  it('checks the code shape and builds the app URL', () => {
    expect(isAppLinkCode(CODE)).toBe(true);
    expect(isAppLinkCode('cml1.short')).toBe(false);
    expect(isAppLinkCode('<script>alert(1)</script>xxxxxxxx')).toBe(false);
    expect(openInAppUrl(CODE)).toBe(`courtmastr://l/${CODE}`);
  });

  it('escapes names on the print sheet and puts each QR on its own page', () => {
    const html = qrSheetHtml('Stickers', [
      { title: 'Score <Court 1>', subtitle: 'O"Neil & Co', qrDataUrl: 'data:image/png;base64,AAA' },
      { title: 'Score Court 2', subtitle: 'x', qrDataUrl: 'data:image/png;base64,BBB' },
    ]);
    expect(html).toContain('Score &lt;Court 1&gt;');
    expect(html).toContain('O&quot;Neil &amp; Co');
    expect(html).not.toContain('<Court 1>');
    expect(html.match(/class="card"/g)).toHaveLength(2);
  });
});

describe('/l/:code page', () => {
  it('offers the app and the scorer PIN step for a court sticker', async () => {
    routeState.params = { code: CODE };
    api.POST.mockResolvedValue(apiOk(link('court_scorer')));
    const wrapper = mountView();
    await flushPromises();
    expect(api.POST).toHaveBeenCalledWith('/public/app-link-resolutions', { body: { code: CODE } });
    expect(wrapper.text()).toContain('Score Court 2');
    expect(wrapper.get('[data-testid="app-link-open-app"]').attributes('href')).toBe(`courtmastr://l/${CODE}`);
    const web = JSON.parse(wrapper.get('[data-testid="app-link-web"]').attributes('data-to') ?? '{}');
    expect(web).toEqual({ name: 'volunteer-scoring-access', params: { tournamentId: 't1' }, query: { redirect: '/volunteer-court-scorer/t1/c2', link: CODE } });
  });

  it('offers web self check-in for the venue poster', async () => {
    routeState.params = { code: CODE };
    api.POST.mockResolvedValue(apiOk(link('venue_check_in')));
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.text()).toContain('Check in to Spring Open');
    const web = JSON.parse(wrapper.get('[data-testid="app-link-web"]').attributes('data-to') ?? '{}');
    expect(web).toEqual({ name: 'self-check-in', params: { tournamentId: 't1' } });
  });

  it('says the code expired without calling the API for a malformed code', async () => {
    routeState.params = { code: 'not-a-code' };
    const wrapper = mountView();
    await flushPromises();
    expect(api.POST).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="app-link-failure"]').text()).toContain('expired');
  });

  it('says the code expired when the API refuses it', async () => {
    routeState.params = { code: CODE };
    api.POST.mockResolvedValue(apiFail(404, { code: 'LINK_INVALID' }));
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.get('[data-testid="app-link-failure"]').text()).toContain('fresh QR code');
  });
});
