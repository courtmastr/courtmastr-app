import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Match } from '@/types';
import PublicScheduleView from '@/features/public/views/PublicScheduleView.vue';
import {
  makePublicMatch,
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const runtime = {
  canInstall: false,
};

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  installApp: vi.fn(),
  dismissInstallPrompt: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: {},
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
    replace: mockDeps.routerReplace,
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

vi.mock('@/composables/useDurationFormatter', () => ({
  useDurationFormatter: () => ({
    formatDuration: (minutes: number) => `${minutes} min`,
    formatDurationAgo: (minutes: number) => `${minutes} min ago`,
  }),
}));

vi.mock('@/composables/usePwaInstallPrompt', () => ({
  usePwaInstallPrompt: () => ({
    canInstall: {
      get value() {
        return runtime.canInstall;
      },
    },
    installApp: mockDeps.installApp,
    dismiss: mockDeps.dismissInstallPrompt,
  }),
}));

const mountView = () =>
  shallowMount(PublicScheduleView, {
    global: {
      stubs: [
        'v-container',
        'v-row',
        'v-col',
        'v-card',
        'v-card-title',
        'v-card-text',
        'v-card-subtitle',
        'v-list',
        'v-list-item',
        'v-list-item-title',
        'v-list-item-subtitle',
        'v-chip',
        'v-btn',
        'v-icon',
        'v-select',
        'v-alert',
        'v-chip-group',
        'v-tooltip',
        'v-text-field',
        'v-switch',
        'v-divider',
        'v-spacer',
        'v-card-actions',
        'ActivityFeed',
      ],
    },
  });

const unwrapBoolean = (value: unknown): boolean => {
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return Boolean((value as { value?: unknown }).value);
  }
  return false;
};

const readBoolean = (value: unknown): boolean => {
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return Boolean((value as { value?: unknown }).value);
  }
  throw new Error('Expected boolean computed value');
};

const readArray = <T>(value: unknown): T[] => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && 'value' in value) {
    const unwrapped = (value as { value?: unknown }).value;
    if (Array.isArray(unwrapped)) return unwrapped as T[];
  }
  throw new Error('Expected array computed value');
};

describe('PublicScheduleView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.canInstall = false;
    publicFixtures.aliases = { t1: 'spring-open' };
    publicFixtures.tournament = makePublicTournament();

    mockDeps.routerPush.mockReset();
    mockDeps.routerReplace.mockReset();
    mockDeps.installApp.mockReset().mockResolvedValue(true);
    mockDeps.dismissInstallPrompt.mockReset();
  });

  it('shows not-found state when the tournament is not public', async () => {
    publicFixtures.tournament = null;
    publicFixtures.aliases = {};

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { notFound: boolean | { value: boolean } };
    expect(unwrapBoolean(vm.notFound)).toBe(true);
    expect(publicReadModelsModule.fetchPublicSchedule).not.toHaveBeenCalledWith('t1', null);
    wrapper.unmount();
  });

  it('only treats published planned matches as public schedule entries', async () => {
    // schedule.json lists published matches only; an entry without a time is not a planned slot.
    publicFixtures.schedule = {
      tournamentId: 't1',
      nextCursor: null,
      items: [
        makePublicMatch({ id: 'm1', time: '2026-02-27T11:00:00.000Z' }),
        makePublicMatch({ id: 'm3' }),
      ],
    };

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      hasPublishedSchedule: boolean | { value: boolean };
      publishedMatches: Match[] | { value: Match[] };
    };
    const publishedMatches = readArray<Match>(vm.publishedMatches);

    expect(unwrapBoolean(vm.hasPublishedSchedule)).toBe(true);
    expect(publishedMatches).toHaveLength(1);
    expect(publishedMatches[0].id).toBe('m1');
    expect(publishedMatches[0].participant1Name).toBe('Alex Kim');
    wrapper.unmount();
  });

  it('does not show unpublished-schedule alert when live data is visible', async () => {
    publicFixtures.live = [makePublicMatch({ id: 'm-live', status: 'in_progress' })];

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      hasPublishedSchedule: boolean | { value: boolean };
      nowPlayingItems: Match[] | { value: Match[] };
      shouldShowUnpublishedScheduleAlert: boolean | { value: boolean };
    };

    expect(unwrapBoolean(vm.hasPublishedSchedule)).toBe(false);
    expect(readArray<Match>(vm.nowPlayingItems)).toHaveLength(1);
    expect(readBoolean(vm.shouldShowUnpublishedScheduleAlert)).toBe(false);
    wrapper.unmount();
  });

  it('exposes live-match status for header live badge rendering', async () => {
    publicFixtures.schedule = {
      tournamentId: 't1',
      nextCursor: null,
      items: [makePublicMatch({ id: 'm-live', status: 'in_progress', time: '2026-02-27T12:00:00.000Z' })],
    };

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      hasLiveMatches: boolean | { value: boolean };
    };

    expect(readBoolean(vm.hasLiveMatches)).toBe(true);
    wrapper.unmount();
  });

  it('exposes install-prompt state for spectator install banner rendering', async () => {
    runtime.canInstall = true;

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      showInstallPrompt: boolean | { value: boolean };
    };

    expect(readBoolean(vm.showInstallPrompt)).toBe(true);
    wrapper.unmount();
  });
});
