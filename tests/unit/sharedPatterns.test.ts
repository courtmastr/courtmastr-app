import { describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import CountChipStrip from '@/components/common/CountChipStrip.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import StatusBandCard from '@/components/common/StatusBandCard.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LiveBadge from '@/components/common/LiveBadge.vue';
import ScoreLine from '@/components/common/ScoreLine.vue';
import StatusChip from '@/components/common/StatusChip.vue';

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
  'v-sheet': passthrough('div'),
  'v-icon': passthrough('i'),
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

describe('Redesign PR 3 additions', () => {
  it('PageHeader shows the context label, a back link and the status slot around its one h1', () => {
    const wrapper = mount(PageHeader, {
      props: { title: 'Match Control', context: 'Spring Open', backTo: '/tournaments/t1' },
      slots: { status: '<span data-testid="status">Live</span>' },
      global: { stubs },
    });
    expect(wrapper.findAll('h1')).toHaveLength(1);
    expect(wrapper.get('[data-testid="page-header-context"]').text()).toBe('Spring Open');
    expect(wrapper.get('[data-testid="page-header-back"]').attributes('aria-label')).toBe('Back');
    expect(wrapper.find('[data-testid="status"]').exists()).toBe(true);
  });

  it('PageHeader leaves out context and back link when not given', () => {
    const wrapper = mount(PageHeader, { props: { title: 'Courts' }, global: { stubs } });
    expect(wrapper.find('[data-testid="page-header-context"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="page-header-back"]').exists()).toBe(false);
  });

  it('CountChipStrip colours a chip by its tone unless a colour is set', () => {
    const wrapper = mount(CountChipStrip, {
      props: { items: [{ value: 'live', label: 'Live', count: 2, tone: 'live' }, { value: 'x', label: 'X', count: 1, tone: 'problem', color: 'primary' }], modelValue: 'live' },
      global: { stubs },
    });
    expect(wrapper.get('[data-testid="count-chip-live"]').attributes('color')).toBe('success');
    expect(wrapper.get('[data-testid="count-chip-live"]').attributes('data-tone')).toBe('live');
    expect(wrapper.get('[data-testid="count-chip-x"]').attributes('color')).toBe('primary');
  });

  it('StatusChip renders a tone and label, and LiveBadge keeps its name and text', () => {
    const chip = mount(StatusChip, { props: { tone: 'problem', label: 'Late' } });
    expect(chip.attributes('data-tone')).toBe('problem');
    expect(chip.text()).toBe('Late');
    const live = mount(LiveBadge);
    expect(live.attributes('aria-label')).toBe('Live');
    expect(live.text()).toBe('LIVE');
    expect(live.classes()).toContain('live-badge');
  });

  it('EmptyState offers an action by label and emits it, or links with `to`', async () => {
    const wrapper = mount(EmptyState, { props: { title: 'No courts', actionLabel: 'Add court' }, global: { stubs } });
    await wrapper.get('[data-testid="empty-state-action"]').trigger('click');
    expect(wrapper.emitted('action')).toHaveLength(1);
    const link = mount(EmptyState, { props: { title: 'No courts', actionLabel: 'Add court', to: '/courts/new' }, global: { stubs } });
    expect(link.get('[data-testid="empty-state-action"]').attributes('to')).toBe('/courts/new');
    const none = mount(EmptyState, { props: { title: 'Nothing' }, global: { stubs } });
    expect(none.find('[data-testid="empty-state-action"]').exists()).toBe(false);
  });

  it('StatusBandCard draws a tone band', () => {
    const wrapper = mount(StatusBandCard, { props: { label: 'Playing', tone: 'live' }, global: { stubs } });
    expect(wrapper.get('[data-testid="status-band"]').classes()).toContain('status-band-card__band--live');
  });

  it('ScoreLine shows both sides, labelled game columns, the server and the winner', () => {
    const wrapper = mount(ScoreLine, { props: { sides: ['Ana / Bo', 'Cy / Di'], games: [[21, 18], [17, 21], [21, 15]], serving: 1, winner: 0 }, global: { stubs } });
    expect(wrapper.findAll('[data-testid="score-line-label"]').map((l) => l.text())).toEqual(['Games', 'G1', 'G2', 'G3']);
    const side0 = wrapper.get('[data-testid="score-line-side-0"]');
    expect(side0.text()).toContain('Ana / Bo');
    expect(side0.get('[data-testid="score-line-games"]').text()).toBe('2');
    expect(side0.findAll('.score-line__game').map((g) => g.text())).toEqual(['21', '17', '21']);
    expect(side0.classes()).toContain('score-line__row--winner');
    expect(wrapper.get('[data-testid="score-line-side-1"] .score-line__serve').attributes('aria-label')).toBe('Serving');
  });

  it('ScoreLine while live labels only the current game and counts finished games', () => {
    const wrapper = mount(ScoreLine, { props: { sides: ['A', 'B'], games: [[21, 18], [9, 7]], live: true }, global: { stubs } });
    expect(wrapper.findAll('[data-testid="score-line-label"]').map((l) => l.text())).toEqual(['Games', 'Game 2 pts']);
    expect(wrapper.get('[data-testid="score-line-side-0"] [data-testid="score-line-games"]').text()).toBe('1');
    expect(wrapper.get('[data-testid="score-line-side-0"]').findAll('.score-line__game').map((g) => g.text())).toEqual(['9']);
    expect(wrapper.get('[data-testid="score-line-side-0"]').attributes('aria-label')).toBe('A: Games 1, game 2 points 9');
  });

  it('ScoreLine compact shows Games only until "Game scores" is pressed', async () => {
    const wrapper = mount(ScoreLine, { props: { sides: ['A', 'B'], games: [[21, 18], [21, 7]], compact: true }, global: { stubs } });
    expect(wrapper.findAll('[data-testid="score-line-label"]').map((l) => l.text())).toEqual(['Games']);
    const toggle = wrapper.get('[data-testid="score-line-toggle"]');
    expect(toggle.text()).toBe('Game scores');
    await toggle.trigger('click');
    expect(wrapper.findAll('[data-testid="score-line-label"]').map((l) => l.text())).toEqual(['Games', 'G1', 'G2']);
  });
});
