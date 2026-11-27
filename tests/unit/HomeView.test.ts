import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import type { ReviewRecord } from '@/types';
import HomeView from '@/features/public/views/HomeView.vue';

const runtime = {
  isAuthenticated: false,
  approvedReviews: [] as ReviewRecord[],
};

const mockDeps = vi.hoisted(() => ({
  subscribeApprovedReviews: vi.fn(),
  unsubscribeApprovedReviews: vi.fn(),
  setMetadata: vi.fn(),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    isAuthenticated: runtime.isAuthenticated,
  }),
}));

vi.mock('@/composables/usePublicPageMetadata', () => ({
  usePublicPageMetadata: mockDeps.setMetadata,
}));

vi.mock('@/stores/reviews', () => ({
  useReviewStore: () => ({
    approvedReviews: runtime.approvedReviews,
    subscribeApprovedReviews: mockDeps.subscribeApprovedReviews,
    unsubscribeApprovedReviews: mockDeps.unsubscribeApprovedReviews,
  }),
}));

const mountView = () => shallowMount(HomeView, {
  global: {
    renderStubDefaultSlot: true,
    stubs: [
      'v-container',
      'v-divider',
      'v-btn',
      'v-card',
    ],
  },
});

describe('HomeView', () => {
  beforeEach(() => {
    runtime.isAuthenticated = false;
    runtime.approvedReviews = [];
    mockDeps.subscribeApprovedReviews.mockReset();
    mockDeps.unsubscribeApprovedReviews.mockReset();
    mockDeps.setMetadata.mockReset();
  });

  it('subscribes approved reviews on mount and shows fallback reviews when none are approved', async () => {
    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { reviewsForDisplay: ReviewRecord[] | { value: ReviewRecord[] } };
    const reviews = Array.isArray(vm.reviewsForDisplay) ? vm.reviewsForDisplay : vm.reviewsForDisplay.value;

    expect(mockDeps.subscribeApprovedReviews).toHaveBeenCalledWith({ featuredOnly: false, limitCount: 6 });
    expect(reviews.length).toBeGreaterThan(0);
  });

  it('shows product capabilities without loading any tournament data (#255)', async () => {
    const wrapper = mountView();
    await flushPromises();

    const vm = wrapper.vm as unknown as { credibilityStats: Array<{ label: string; value: string }> };

    expect(vm.credibilityStats.map((item) => item.value)).toEqual(['Live Roster', 'Real-Time Scores', 'Self + Front Desk']);
    expect(wrapper.html()).not.toContain('temporarily unavailable');
  });
});
