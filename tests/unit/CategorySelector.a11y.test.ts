import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import CategorySelector from '@/features/public/components/snapshot/CategorySelector.vue';
import type { CategorySnapshot } from '@/types';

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

const makeCategory = (id: string, name: string): CategorySnapshot => ({
  id,
  name,
  format: 'pool_to_elimination',
  schedule: [],
  pools: [],
  standings: [],
});

describe('CategorySelector accessibility', () => {
  it('marks only the selected chip as pressed inside a labelled group', () => {
    const wrapper = mount(CategorySelector, {
      props: {
        categories: [makeCategory('c1', "Men's Doubles"), makeCategory('c2', "Women's Singles")],
        modelValue: 'c2',
      },
    });

    const group = wrapper.find('.cat-selector__chips');
    expect(group.attributes('role')).toBe('group');
    expect(group.attributes('aria-labelledby')).toBe('cat-selector-label');

    const pressed = wrapper.findAll('.cat-chip').filter((c) => c.attributes('aria-pressed') === 'true');
    expect(pressed).toHaveLength(1);
    expect(pressed[0].text()).toBe("Women's Singles");
    wrapper.unmount();
  });
});
