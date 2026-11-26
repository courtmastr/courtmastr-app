import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import TournamentLandingTemplateView from '@/features/public/views/TournamentLandingTemplateView.vue';
import {
  makePublicTournament,
  publicFixtures,
  publicReadModelsModule,
  resetPublicFixtures,
} from '@tests/fixtures/publicReadModels';

const runtime = {
  queryTemplate: 'event-night',
};

const mockDeps = vi.hoisted(() => ({
  setMetadata: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    query: runtime.queryTemplate ? { template: runtime.queryTemplate } : {},
  }),
}));

vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);

vi.mock('@/composables/usePublicPageMetadata', () => ({
  usePublicPageMetadata: mockDeps.setMetadata,
}));

const readString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return String((value as { value?: unknown }).value ?? '');
  }
  throw new Error('Expected string value');
};

const readBoolean = (value: unknown): boolean => {
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return Boolean((value as { value?: unknown }).value);
  }
  throw new Error('Expected boolean value');
};

const mountView = () =>
  shallowMount(TournamentLandingTemplateView, {
    global: {
      stubs: [
        'TournamentPublicShell',
        'v-row',
        'v-col',
        'v-card',
        'v-card-text',
        'v-icon',
        'v-btn',
        'v-chip',
        'v-divider',
      ],
    },
  });

describe('TournamentLandingTemplateView', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetPublicFixtures();
    runtime.queryTemplate = 'event-night';
    publicFixtures.tournament = makePublicTournament({ name: 'Spring Invitational', location: 'Chicago, IL' });
    publicFixtures.aliases = { t1: 'spring-open' };
    mockDeps.setMetadata.mockReset();
  });

  it('loads tournament and resolves requested template variant', async () => {
    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      resolvedThemeKey: string | { value: string };
      notFound: boolean | { value: boolean };
      tournamentLocationLabel: string | { value: string };
    };

    expect(publicReadModelsModule.fetchPublicTournament).toHaveBeenCalledWith('spring-open', null);
    expect(readString(vm.resolvedThemeKey)).toBe('event-night');
    expect(readBoolean(vm.notFound)).toBe(false);
    expect(readString(vm.tournamentLocationLabel)).toBe('Chicago, IL');
    expect(mockDeps.setMetadata).toHaveBeenCalledWith(expect.objectContaining({
      canonicalPath: '/tournaments/t1/landing',
    }));
    wrapper.unmount();
  });

  it('falls back to classic template when query variant is invalid', async () => {
    runtime.queryTemplate = 'unknown-theme';

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      resolvedThemeKey: string | { value: string };
    };

    expect(readString(vm.resolvedThemeKey)).toBe('classic');
    wrapper.unmount();
  });

  it('shows not-found state when the tournament is not public', async () => {
    publicFixtures.tournament = null;
    publicFixtures.aliases = {};

    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as {
      notFound: boolean | { value: boolean };
    };

    expect(readBoolean(vm.notFound)).toBe(true);
    wrapper.unmount();
  });
});
