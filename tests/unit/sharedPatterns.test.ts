import { describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import CountChipStrip from '@/components/common/CountChipStrip.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import StatusBandCard from '@/components/common/StatusBandCard.vue';

// Plain stand-ins for the Vuetify pieces these components use.
const passthrough = (tag: string) => defineComponent({
  inheritAttrs: false,
  setup(_, { slots, attrs }) {
    return () => h(tag, attrs, slots.default?.());
  },
});
const stubs = {
  'v-chip': passthrough('button'),
  'v-btn': passthrough('button'),
  'v-card': passthrough('div'),
  'v-card-item': passthrough('div'),
  'v-menu': defineComponent({ setup: (_, { slots }) => () => h('div', slots.activator?.({ props: {} })) }),
  'v-list': passthrough('ul'),
  'v-list-item': passthrough('li'),
  'v-progress-circular': passthrough('span'),
};

const items = [
  { value: 'approved', label: 'Approved', count: 12 },
  { value: 'pending', label: 'Pending', count: 3, color: 'warning' },
];

describe('CountChipStrip', () => {
  it('selects a chip and clears it when selected again', async () => {
    const wrapper = mount(CountChipStrip, { props: { items, modelValue: null }, global: { stubs } });
    expect(wrapper.text()).toContain('Approved');
    expect(wrapper.text()).toContain('12');

    await wrapper.get('[data-testid="count-chip-pending"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['pending']);

    await wrapper.setProps({ modelValue: 'pending' });
    expect(wrapper.get('[data-testid="count-chip-pending"]').attributes('aria-pressed')).toBe('true');
    await wrapper.get('[data-testid="count-chip-pending"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual([null]);

    await wrapper.get('[data-testid="count-chip-approved"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[2]).toEqual(['approved']);
  });

  it('shows a spinner instead of the count while loading', async () => {
    const wrapper = mount(CountChipStrip, { props: { items, modelValue: null, loading: true }, global: { stubs } });
    expect(wrapper.find('[data-testid="count-chip-loading-approved"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('12');

    await wrapper.setProps({ loading: false });
    expect(wrapper.find('[data-testid="count-chip-loading-approved"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('12');
  });
});

describe('PageHeader', () => {
  it('shows the title, runs the primary action and offers the overflow menu', async () => {
    let ran = 0;
    const wrapper = mount(PageHeader, {
      props: { title: 'Courts', subtitle: 'Main hall', primaryAction: { label: 'Add court', handler: () => { ran += 1; } }, overflow: [{ label: 'Export' }] },
      global: { stubs },
    });
    expect(wrapper.get('h1').text()).toBe('Courts');
    expect(wrapper.text()).toContain('Main hall');
    await wrapper.get('[data-testid="page-header-primary"]').trigger('click');
    expect(ran).toBe(1);
    expect(wrapper.find('[data-testid="page-header-overflow"]').exists()).toBe(true);
  });

  it('leaves out the overflow button when there is nothing in it', () => {
    const wrapper = mount(PageHeader, { props: { title: 'Players' }, global: { stubs } });
    expect(wrapper.find('[data-testid="page-header-overflow"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="page-header-primary"]').exists()).toBe(false);
  });
});

describe('StatusBandCard', () => {
  it('draws the band in the given colour with its label', () => {
    const wrapper = mount(StatusBandCard, { props: { label: 'Playing', color: 'success', title: 'Court 1' }, global: { stubs } });
    const band = wrapper.get('[data-testid="status-band"]');
    expect(band.text()).toBe('Playing');
    expect(band.classes()).toContain('bg-success');
  });
});
