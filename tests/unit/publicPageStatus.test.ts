import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import PublicPageHeader from '@/features/public/components/snapshot/PublicPageHeader.vue';
import PublicPagePanel from '@/features/tournaments/components/PublicPagePanel.vue';

const runtime = vi.hoisted(() => ({
  showToast: vi.fn(),
  publishSnapshot: vi.fn(),
  fetchPublicSnapshot: vi.fn(),
}));

vi.mock('gsap', () => ({
  gsap: {
    from: vi.fn(),
    timeline: vi.fn(() => ({ from: function () { return this; } })),
    matchMedia: vi.fn(() => ({ add: vi.fn() })),
    context: vi.fn((callback: () => void) => {
      callback();
      return { revert: vi.fn() };
    }),
  },
}));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,') } }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: runtime.showToast }) }));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ updateTournament: vi.fn() }) }));
vi.mock('@/composables/usePublishSnapshot', async () => {
  const { ref } = await import('vue');
  return { usePublishSnapshot: () => ({ publishing: ref(false), error: ref(null), publishSnapshot: runtime.publishSnapshot }) };
});
vi.mock('@/composables/useTbdSchedule', async () => {
  const { ref } = await import('vue');
  return {
    useTbdSchedule: () => ({ entries: ref([]), loading: ref(false), loadTbdEntries: vi.fn(), addTbdEntry: vi.fn(), removeTbdEntry: vi.fn() }),
  };
});
vi.mock('@/services/publicReadModels', () => ({ fetchPublicSnapshot: runtime.fetchPublicSnapshot }));

const meta = (pushedAt: string) => ({
  tournamentId: 't1',
  slug: 'lakeside-winter-cup-2027',
  name: 'Lakeside Winter Cup',
  startDate: '2027-01-09',
  endDate: '2027-01-10',
  pushedAt,
  pushedBy: '',
});

const headerStubs = { 'v-icon': true, 'v-btn': { props: ['to'], template: '<a data-testid="public-register-button" :data-to="JSON.stringify(to)"><slot /></a>' } };

describe('PublicPageHeader', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T12:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows "Registration open", a Register link and the entry deadline (#292)', () => {
    const wrapper = mount(PublicPageHeader, {
      props: {
        meta: meta('2026-11-28T11:59:00.000Z'),
        status: 'registration',
        registrationDeadline: '2027-01-08T18:00:00.000Z',
        registerTo: { name: 'self-registration', params: { tournamentId: 't1' } },
      },
      global: { stubs: headerStubs },
    });

    expect(wrapper.find('[data-testid="public-state-badge"]').text()).toBe('Registration open');
    const button = wrapper.find('[data-testid="public-register-button"]');
    expect(button.text()).toBe('Register');
    expect(button.attributes('data-to')).toContain('self-registration');
    expect(wrapper.find('[data-testid="public-deadline"]').text()).toMatch(/^Entries close \w{3} \d{1,2} \w{3}/);
    expect(wrapper.find('[data-testid="public-deadline"] time').attributes('datetime')).toBe('2027-01-08T18:00:00.000Z');
    wrapper.unmount();
  });

  it('counts down in hours within 48 hours of the deadline', () => {
    const wrapper = mount(PublicPageHeader, {
      props: { meta: meta('2026-11-28T11:59:00.000Z'), status: 'registration', registrationDeadline: '2026-11-29T12:00:00.000Z', registerTo: { name: 'x' } },
      global: { stubs: headerStubs },
    });
    expect(wrapper.find('[data-testid="public-deadline"]').text()).toBe('Entries close in 24 hours');
    wrapper.unmount();
  });

  it('replaces the button with text once registration is closed', () => {
    const wrapper = mount(PublicPageHeader, {
      props: { meta: meta('2026-11-28T11:59:00.000Z'), status: 'registration', registrationDeadline: '2026-11-27T12:00:00.000Z', registerTo: { name: 'x' } },
      global: { stubs: headerStubs },
    });
    expect(wrapper.find('[data-testid="public-state-badge"]').text()).toBe('Registration closed');
    expect(wrapper.find('[data-testid="public-register-button"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="public-registration-closed"]').text()).toBe('Registration is closed.');
    wrapper.unmount();
  });

  it('reads "View my entry" for a player who already entered', () => {
    const wrapper = mount(PublicPageHeader, {
      props: { meta: meta('2026-11-28T11:59:00.000Z'), status: 'registration', registerTo: { name: 'x' }, myEntryTo: { name: 'dashboard' } },
      global: { stubs: headerStubs },
    });
    expect(wrapper.find('[data-testid="public-register-button"]').text()).toBe('View my entry');
    wrapper.unmount();
  });

  it('warns that scores may be behind when a live snapshot is older than 5 minutes (#282)', () => {
    const fresh = mount(PublicPageHeader, { props: { meta: meta('2026-11-28T11:58:00.000Z'), status: 'active' }, global: { stubs: headerStubs } });
    expect(fresh.find('[data-testid="public-updated-pill"]').text()).toBe('Updated 2m ago');
    fresh.unmount();

    const stale = mount(PublicPageHeader, { props: { meta: meta('2026-11-28T11:48:00.000Z'), status: 'active' }, global: { stubs: headerStubs } });
    const pill = stale.find('[data-testid="public-updated-pill"]');
    expect(pill.text()).toBe('Updated 12m ago. Scores may be behind.');
    expect(pill.classes()).toContain('pub-badge--stale');
    stale.unmount();
  });
});

const panelStubs = {
  'v-card': { template: '<div><slot /></div>' },
  'v-card-title': { template: '<div><slot /></div>' },
  'v-card-text': { template: '<div><slot /></div>' },
  'v-chip': { template: '<span data-testid="public-page-visibility"><slot /></span>' },
  'v-btn': { props: ['disabled'], template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' },
  'v-icon': true,
  'v-divider': true,
  'v-expand-transition': { template: '<div><slot /></div>' },
  'v-select': true,
  'v-text-field': true,
  'v-progress-linear': true,
  'v-dialog': true,
};

describe('PublicPagePanel (#282)', () => {
  beforeEach(() => {
    runtime.showToast.mockReset();
    runtime.publishSnapshot.mockReset();
    runtime.fetchPublicSnapshot.mockReset();
    runtime.fetchPublicSnapshot.mockResolvedValue({ kind: 'fresh', etag: null, data: { meta: meta(new Date().toISOString()), categories: [] } });
  });

  it('a draft is private: no update button, so no success toast is possible', async () => {
    const wrapper = mount(PublicPagePanel, {
      props: { tournamentId: 't1', categories: [], slug: 'cup', status: 'draft' },
      global: { stubs: panelStubs },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="public-page-visibility"]').text()).toBe('Private');
    expect(wrapper.text()).toContain('This tournament is a draft. The public page goes live when you open registration.');
    expect(wrapper.text()).not.toContain('Update now');
    expect(wrapper.text()).not.toContain('Push Update');
    expect(wrapper.text()).toContain('Not public yet');
    expect(runtime.fetchPublicSnapshot).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('a public tournament updates automatically and keeps "Update now" as a fallback', async () => {
    runtime.publishSnapshot.mockResolvedValue('');
    const wrapper = mount(PublicPagePanel, {
      props: { tournamentId: 't1', categories: [], slug: 'cup', status: 'active' },
      global: { stubs: panelStubs },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="public-page-visibility"]').text()).toBe('Public');
    expect(wrapper.text()).toContain('Updates automatically. Last update Just now.');
    const update = wrapper.findAll('button').find((b) => b.text() === 'Update now');
    expect(update).toBeDefined();
    await update?.trigger('click');
    await flushPromises();
    expect(runtime.showToast).toHaveBeenCalledWith('success', 'Public page updated.');
    wrapper.unmount();
  });

  it('says why an update failed, and shows "Final" for a completed tournament', async () => {
    runtime.publishSnapshot.mockRejectedValue(new Error('Server unavailable.'));
    const wrapper = mount(PublicPagePanel, {
      props: { tournamentId: 't1', categories: [], slug: 'cup', status: 'completed' },
      global: { stubs: panelStubs },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="public-page-visibility"]').text()).toBe('Final');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await wrapper.findAll('button').find((b) => b.text() === 'Update now')?.trigger('click');
    await flushPromises();
    expect(runtime.showToast).toHaveBeenCalledWith('error', 'Public page not updated. Server unavailable.');
    consoleError.mockRestore();
    wrapper.unmount();
  });
});
