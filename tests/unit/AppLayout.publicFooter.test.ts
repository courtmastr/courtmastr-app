import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import AppLayout from '@/components/layout/AppLayout.vue';

const runtime = {
  route: {
    path: '/',
    name: 'home',
    params: {} as Record<string, string>,
    meta: { requiresAuth: false, publicMarketingPage: true } as Record<string, unknown>,
  },
  isAuthenticated: false,
  currentUserId: null as string | null,
};

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  signOut: vi.fn(),
  subscribeNotifications: vi.fn(),
  unsubscribeNotifications: vi.fn(),
  markAllAsRead: vi.fn(),
  markAsRead: vi.fn(),
  submitBug: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mockDeps.routerPush,
  }),
  useRoute: () => runtime.route,
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    isAuthenticated: runtime.isAuthenticated,
    isOrganizer: false,
    loading: false,
    currentUser: runtime.currentUserId
      ? {
          id: runtime.currentUserId,
          displayName: 'Test User',
          role: 'viewer',
        }
      : null,
    signOut: mockDeps.signOut,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    unreadCount: 0,
    recentNotifications: [],
    subscribeNotifications: mockDeps.subscribeNotifications,
    unsubscribe: mockDeps.unsubscribeNotifications,
    markAllAsRead: mockDeps.markAllAsRead,
    markAsRead: mockDeps.markAsRead,
    showToast: vi.fn(),
  }),
}));

vi.mock('firebase/functions', () => ({
  getFunctions: () => ({}),
  httpsCallable: () => mockDeps.submitBug,
}));

vi.mock('firebase/storage', () => ({
  getStorage: () => ({}),
  ref: () => ({}),
  uploadBytes: vi.fn().mockResolvedValue(undefined),
  getDownloadURL: vi.fn().mockResolvedValue('https://example.test/screenshot.png'),
}));

vi.mock('vuetify', () => ({
  useDisplay: () => ({
    xs: { value: false },
    smAndDown: { value: false },
    mdAndDown: { value: false },
  }),
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    locale: { value: 'en' },
    setLocale: vi.fn(),
    t: (key: string) => {
      if (key === 'common.englishShort') return 'EN';
      if (key === 'common.spanishShort') return 'ES';
      if (key === 'common.login') return 'Login';
      if (key === 'common.register') return 'Register';
      return key;
    },
  }),
}));

const mountView = () => shallowMount(AppLayout, {
  global: {
    renderStubDefaultSlot: true,
    stubs: [
      'AppNavigation',
      'BreadcrumbNavigation',
      'GlobalSearch',
      'BaseDialog',
      'router-link',
      'router-view',
      'v-layout',
      'v-app-bar',
      'v-app-bar-nav-icon',
      'v-toolbar-title',
      'v-spacer',
      'v-tooltip',
      'v-btn',
      'v-btn-toggle',
      'v-icon',
      'v-badge',
      'v-menu',
      'v-card',
      'v-card-title',
      'v-card-text',
      'v-list',
      'v-list-item',
      'v-list-item-title',
      'v-list-item-subtitle',
      'v-divider',
      'v-avatar',
      'v-chip',
      'v-main',
      'v-container',
      'v-textarea',
      'v-img',
      'v-fade-transition',
    ],
  },
});

describe('AppLayout public footer', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
      key: vi.fn(),
      length: 0,
    });

    runtime.route = {
      path: '/',
      name: 'home',
      params: {},
      meta: { requiresAuth: false, publicMarketingPage: true },
    };
    runtime.isAuthenticated = false;
    runtime.currentUserId = null;

    mockDeps.routerPush.mockReset();
    mockDeps.signOut.mockReset().mockResolvedValue(undefined);
    mockDeps.subscribeNotifications.mockReset();
    mockDeps.unsubscribeNotifications.mockReset();
    mockDeps.markAllAsRead.mockReset();
    mockDeps.markAsRead.mockReset();
    mockDeps.submitBug.mockReset().mockResolvedValue(undefined);
  });

  it('renders public website footer for public routes', () => {
    const wrapper = mountView();
    const mainContent = wrapper.find('v-main-stub');
    expect(mainContent.exists()).toBe(true);
    expect(mainContent.find('public-website-footer-stub').exists()).toBe(true);
    expect(wrapper.find('v-btn-toggle-stub').exists()).toBe(true);
  });

  it('treats the help center as a public marketing route', () => {
    runtime.route = {
      path: '/help',
      name: 'help-center',
      params: {},
      meta: { requiresAuth: false, publicMarketingPage: true },
    };

    const wrapper = mountView();

    expect(wrapper.find('public-website-footer-stub').exists()).toBe(true);
    expect(wrapper.find('v-btn-toggle-stub').exists()).toBe(true);
  });

  it('exposes Help in the public header navigation', () => {
    const wrapper = mountView();

    expect(wrapper.text()).toContain('Home');
    expect(wrapper.text()).toContain('About');
    expect(wrapper.text()).toContain('Pricing');
    expect(wrapper.text()).toContain('Help');
  });

  it('keeps the staff side navigation off the public tournament page for a signed-in user', () => {
    runtime.isAuthenticated = true;
    runtime.currentUserId = 'u1';
    runtime.route = { path: '/t/spring', name: 'tournament-public-page', params: { slug: 'spring' }, meta: { requiresAuth: false, publicViewPage: true } };
    expect(mountView().find('app-navigation-stub').exists()).toBe(false);

    runtime.route = { path: '/tournaments', name: 'tournament-list', params: {}, meta: { requiresAuth: true } };
    expect(mountView().find('app-navigation-stub').exists()).toBe(true);
  });

  it('shows the logo once: the app bar leaves it to the side navigation when that is on screen (CP-204)', () => {
    expect(mountView().find('[data-testid="app-bar-logo"]').exists()).toBe(true);
    runtime.isAuthenticated = true;
    runtime.currentUserId = 'u1';
    runtime.route = { path: '/dashboard', name: 'dashboard', params: {}, meta: { requiresAuth: true } };
    const staff = mountView();
    expect(staff.find('app-navigation-stub').exists()).toBe(true);
    expect(staff.find('[data-testid="app-bar-logo"]').exists()).toBe(false);
  });

  it('keeps marketing pages in the public shell for a signed-in user', () => {
    runtime.isAuthenticated = true;
    runtime.currentUserId = 'u1';
    for (const [path, name] of [['/', 'home'], ['/pricing', 'pricing'], ['/about', 'about']]) {
      runtime.route = { path, name, params: {}, meta: { requiresAuth: false, publicMarketingPage: true } };
      const wrapper = mountView();
      expect(wrapper.find('app-navigation-stub').exists()).toBe(false);
      expect(wrapper.find('v-app-bar-nav-icon-stub').exists()).toBe(false);
      expect(wrapper.find('nav.public-marketing-nav').exists()).toBe(true);
      expect(wrapper.find('public-website-footer-stub').exists()).toBe(true);
    }
  });

  it('exposes Help Center in the authenticated user menu', () => {
    runtime.route = {
      path: '/tournaments',
      name: 'tournament-list',
      params: {},
      meta: { requiresAuth: true },
    };
    runtime.isAuthenticated = true;
    runtime.currentUserId = 'user-1';

    const wrapper = mountView();
    const menuItemTitles = wrapper.findAll('v-list-item-stub')
      .map((item) => item.attributes('title'));

    // A viewer/player account gets the player dashboard and the account page, never "My Tournaments" (#298).
    expect(menuItemTitles).toContain('My dashboard');
    expect(menuItemTitles).not.toContain('My Tournaments');
    expect(menuItemTitles).toContain('Account');
    expect(menuItemTitles).toContain('Help Center');
  });

  it('hides public website footer for authenticated routes', () => {
    runtime.route.meta = { requiresAuth: true };
    const wrapper = mountView();
    expect(wrapper.find('public-website-footer-stub').exists()).toBe(false);
    expect(wrapper.find('v-btn-toggle-stub').exists()).toBe(false);
  });

  it('hides public website footer for non-marketing public routes', () => {
    runtime.route.meta = { requiresAuth: false };
    const wrapper = mountView();
    expect(wrapper.find('public-website-footer-stub').exists()).toBe(false);
  });

  it('hides public website footer for obs overlay routes', () => {
    runtime.route.meta = { requiresAuth: false, obsOverlay: true };
    const wrapper = mountView();
    expect(wrapper.find('public-website-footer-stub').exists()).toBe(false);
    expect(wrapper.find('v-btn-toggle-stub').exists()).toBe(false);
  });
});
