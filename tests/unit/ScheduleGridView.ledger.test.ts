// Planner grid (spec 03 PR 3c): with a venue day the grid shows a lock toggle per slot, published and draft styling,
// other holders' time hatched with their name, time outside own windows greyed, plan conflicts, and preview ghosts.
import { describe, expect, it } from 'vitest';
import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';
import type { Court, Match } from '@/types';
import ScheduleGridView from '@/features/tournaments/components/ScheduleGridView.vue';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';

const at = (hhmm: string): string => `2026-12-05T${hhmm}:00.000Z`;

const match = (id: string, start: string, end: string, over: Partial<Match> = {}): Match => ({
  id,
  tournamentId: 't1',
  categoryId: 'ms',
  round: 1,
  matchNumber: Number(id.slice(1)),
  status: 'ready',
  scores: [],
  participant1Id: `${id}-a`,
  participant2Id: `${id}-b`,
  courtId: 'c1',
  plannedStartAt: new Date(at(start)),
  plannedEndAt: new Date(at(end)),
  scheduleStatus: 'draft',
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
}) as Match;

const court = (id: string, n: number): Court => ({ id, tournamentId: 't1', name: `Court ${n}`, number: n, status: 'available', createdAt: new Date(0), updatedAt: new Date(0) }) as Court;

const venueDay: VenueDay = {
  venueId: 'v1',
  day: '2026-12-05',
  version: 3,
  windows: [
    { id: 'w1', courtId: 'c1', holderName: 'Spring Open', own: true, startAt: at('09:00'), endAt: at('10:00') },
    { id: 'w2', courtId: 'c1', holderName: 'Smash Club', own: false, startAt: at('10:00'), endAt: at('11:00') },
  ],
  slots: [
    { matchId: 'm1', categoryId: 'ms', courtId: 'c1', startAt: at('09:00'), endAt: at('09:30'), locked: true, published: true, people: [] },
    { matchId: 'm2', categoryId: 'ms', courtId: 'c1', startAt: at('09:30'), endAt: at('10:00'), locked: false, published: false, people: [] },
  ],
  busy: [],
  unscheduled: [],
  planConflicts: [{ matchId: 'm2', personId: 'p1', personName: 'Ana', conflictingMatchId: null, courtId: 'c1' }],
};

const Activator = defineComponent({ template: '<div><slot name="activator" :props="{}" /></div>' });
const Btn = defineComponent({ inheritAttrs: false, emits: ['click'], template: '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>' });
const Pass = defineComponent({ template: '<div><slot /></div>' });
const Icon = defineComponent({ inheritAttrs: false, template: '<i v-bind="$attrs" />' });

const mountGrid = (matches: Match[], ghostIds?: Set<string>) =>
  mount(ScheduleGridView, {
    props: {
      matches,
      allMatches: matches,
      courts: [court('c1', 1), court('c2', 2)],
      getCategoryName: () => "Men's Singles",
      getParticipantName: (id: string | undefined) => id ?? 'TBD',
      venueDay,
      ghostIds,
    },
    global: {
      stubs: {
        'v-tooltip': Activator, 'v-btn': Btn, 'v-icon': Icon, 'v-chip': { template: '<span class="chip"><slot /></span>' },
        'v-btn-toggle': true, 'v-alert': true, 'v-expansion-panels': Pass, 'v-expansion-panel': Pass, 'v-expansion-panel-title': Pass, 'v-expansion-panel-text': Pass, 'v-list': Pass, 'v-list-item': Btn,
      },
    },
  });

describe('ScheduleGridView with a venue day', () => {
  const placed = [match('m1', '09:00', '09:30', { scheduleStatus: 'published', publishedAt: new Date(0) }), match('m2', '09:30', '10:00')];

  it('toggles a lock and never drags in the planner', async () => {
    const wrapper = mountGrid(placed);
    const locks = wrapper.findAll('[data-testid="grid-lock"]');
    expect(locks.map((b) => b.attributes('aria-pressed'))).toEqual(['true', 'false']);
    await locks[1].trigger('click');
    await locks[0].trigger('click');
    expect(wrapper.emitted('toggle-lock')).toEqual([['m2', true], ['m1', false]]);
    expect(wrapper.get('[data-testid="grid-card-m2"]').attributes('draggable')).toBe('false');
  });

  it('styles published and draft slots and marks a plan conflict with the names', () => {
    const wrapper = mountGrid(placed);
    expect(wrapper.get('[data-testid="grid-card-m1"]').classes()).toContain('grid-match-card--published');
    const draft = wrapper.get('[data-testid="grid-card-m2"]');
    expect(draft.classes()).toContain('grid-match-card--draft');
    expect(draft.get('[data-testid="grid-conflict"]').attributes('aria-label')).toBe('Ana also plays at this time');
  });

  it('hatches another holder\'s time with its name once, and greys time outside own windows', () => {
    const wrapper = mountGrid(placed);
    expect(wrapper.findAll('.grid-empty-cell--held')).toHaveLength(4);
    expect(wrapper.findAll('.grid-held-label').map((l) => l.text())).toEqual(['Smash Club']);
    // Court 2 has no window, so it is open; court 1 is fully covered by own and held time from 09:00 to 11:00.
    expect(wrapper.findAll('.grid-empty-cell--outside')).toHaveLength(0);
  });

  it('asks to move a slot, and to place an unplanned match', async () => {
    const unplanned = match('m4', '09:00', '09:30');
    unplanned.plannedStartAt = undefined;
    unplanned.plannedEndAt = undefined;
    const wrapper = mountGrid([...placed, unplanned]);
    await wrapper.get('[data-testid="grid-card-m2"] [data-testid="grid-move"]').trigger('click');
    await wrapper.get('[data-testid="grid-place-m4"]').trigger('click');
    expect(wrapper.emitted('move')).toEqual([['m2'], ['m4']]);
  });

  it('lists unplanned matches from two categories that share a match id (CP-074)', async () => {
    const unplanned = (categoryId: string) => ({ ...match('m7', '09:00', '09:30', { categoryId }), plannedStartAt: undefined, plannedEndAt: undefined }) as Match;
    const wrapper = mountGrid([...placed, unplanned('ms'), unplanned('ws')]);
    const items = wrapper.findAllComponents(Btn).filter((c) => c.attributes('data-testid') === 'grid-place-m7');
    expect(items).toHaveLength(2);
    const keys = items.map((c) => c.vm.$.vnode.key);
    expect(new Set(keys).size).toBe(2);
  });

  it('draws preview ghosts without a lock', () => {
    const wrapper = mountGrid([match('m3', '09:00', '09:30', { courtId: 'c2' })], new Set(['m3']));
    const ghost = wrapper.get('[data-testid="grid-card-m3"]');
    expect(ghost.classes()).toContain('grid-match-card--ghost');
    expect(ghost.text()).toContain('Preview');
    expect(ghost.find('[data-testid="grid-lock"]').exists()).toBe(false);
    expect(ghost.find('[data-testid="grid-move"]').exists()).toBe(false);
  });
});
