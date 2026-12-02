// Planner page (spec 03 PR 3c): it loads the tournament's start day, follows scheduleUpdated, previews and applies
// one request built from the form, lists what could not be planned, and shows the store's banner.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, reactive } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';

const deps = vi.hoisted(() => ({
  query: {} as Record<string, string>,
  store: null as null | Record<string, unknown>,
  showToast: vi.fn(),
  unwatch: vi.fn(),
  matchStore: {
    matches: [] as Array<Record<string, unknown>>,
    fetchMatches: vi.fn().mockResolvedValue(undefined),
    subscribeAllMatches: vi.fn(),
    unsubscribeAll: vi.fn(),
  },
}));

const download = vi.hoisted(() => vi.fn());
vi.mock('@/features/tournaments/utils/scheduleExport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/tournaments/utils/scheduleExport')>()),
  downloadScheduleAsExcel: download,
}));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { tournamentId: 't1' }, query: deps.query }) }));
vi.mock('@/stores/schedule', () => ({ useMatchScheduleStore: () => deps.store }));
vi.mock('@/stores/matches', () => ({ useMatchStore: () => deps.matchStore }));
vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => ({ subscribeRegistrations: vi.fn(), subscribePlayers: vi.fn(), unsubscribeAll: vi.fn() }),
}));
vi.mock('@/composables/useParticipantResolver', () => ({ useParticipantResolver: () => ({ getParticipantName: (id?: string) => id ?? 'TBD' }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));
vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    fetchTournament: vi.fn().mockResolvedValue(undefined),
    currentTournament: { id: 't1', startDate: new Date(2026, 11, 5, 10) },
    categories: [{ id: 'ms', name: "Men's Singles" }, { id: 'ws', name: "Women's Singles" }],
    courts: [{ id: 'c2', name: 'Court 2', number: 2 }, { id: 'c1', name: 'Court 1', number: 1 }],
  }),
}));

const { default: PlannerView } = await import('@/features/tournaments/views/PlannerView.vue');

const venueDay = (version: number) => ({ venueId: 'v1', day: '2026-12-05', version, windows: [], slots: [], busy: [], unscheduled: [], planConflicts: [] });

const Pass = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot name="prepend" /><slot /><slot name="append" /></div>' });
const Btn = defineComponent({ inheritAttrs: false, props: { disabled: Boolean }, emits: ['click'], template: '<button :disabled="disabled" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' });
const Grid = defineComponent({
  name: 'ScheduleGridView',
  props: { matches: { type: Array, default: () => [] }, ghostIds: { type: Set, default: () => new Set() } },
  emits: ['toggle-lock'],
  template: '<div data-testid="grid-stub" />',
});
const MoveDialog = defineComponent({
  name: 'ScheduleMatchDialog',
  props: { modelValue: Boolean, match: { type: Object, default: null }, day: { type: String, default: '' } },
  template: '<div data-testid="move-dialog-stub" />',
});
const WindowsCard = defineComponent({
  name: 'CourtWindowsCard',
  props: { tournamentId: { type: String, default: '' }, day: { type: String, default: '' }, venueDay: { type: Object, default: null } },
  template: '<div data-testid="windows-stub" />',
});
const Item = defineComponent({ props: { title: { type: String, default: '' }, subtitle: { type: String, default: '' } }, template: '<div class="item">{{ title }}|{{ subtitle }}<slot name="append" /></div>' });

const Model = (name: string) => defineComponent({ name, props: { modelValue: { type: [String, Boolean], default: '' } }, emits: ['update:modelValue'], template: '<div><slot /></div>' });
const RadioGroup = Model('CourtUseRadios');
const Checkbox = Model('BorrowIdleCheckbox');

const mountView = () =>
  mount(PlannerView, {
    global: {
      stubs: {
        'v-container': Pass, 'v-row': Pass, 'v-col': Pass, 'v-card': Pass, 'v-card-title': Pass, 'v-card-text': Pass, 'v-card-actions': Pass,
        'v-list': Pass, 'v-list-item': Item, 'v-alert': Pass, 'v-chip': Pass, 'v-btn': Btn, 'v-radio-group': RadioGroup, 'v-radio': true, 'v-checkbox': Checkbox, 'v-icon': true, 'v-menu': true,
        'v-text-field': true, 'v-select': true, 'v-spacer': true, ScheduleGridView: Grid, ScheduleMatchDialog: MoveDialog, CourtWindowsCard: WindowsCard,
      },
    },
  });

describe('PlannerView', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 1, 12));
    deps.showToast.mockReset();
    deps.store = reactive({
      venueDay: venueDay(2),
      version: 2,
      notice: null as null | { kind: string; text: string },
      showNotice: vi.fn(),
      loadVenueDay: vi.fn().mockResolvedValue(venueDay(2)),
      watchVenueDay: vi.fn(() => deps.unwatch),
      previewDay: vi.fn().mockResolvedValue({
        basedOnVersion: 2,
        assignments: [{ matchId: 'm1', categoryId: 'ms', courtId: 'c1', startAt: '2026-12-05T15:00:00.000Z', endAt: '2026-12-05T15:30:00.000Z' }],
        unscheduled: [{ matchId: 'm9', categoryId: 'ws', reason: 'NO_ELIGIBLE_SLOT' }],
        recommendations: [{ type: 'borrow_idle_courts', message: 'Let the singles borrow idle courts', affectedCategoryIds: ['ws'], affectedMatchIds: ['m9'], confidence: 'high' }],
      }),
      generateDay: vi.fn().mockResolvedValue({ venueDay: venueDay(3), unscheduled: [] }),
      setLocks: vi.fn().mockResolvedValue(venueDay(3)),
      publishDay: vi.fn().mockResolvedValue(venueDay(3)),
      unpublishDay: vi.fn().mockResolvedValue(venueDay(3)),
    });
    deps.matchStore.matches = [
      { id: 'm1', categoryId: 'ms', courtId: 'c2', plannedStartAt: new Date('2026-12-05T14:00:00.000Z') },
      { id: 'm2', categoryId: 'ms' },
      { id: 'm9', tournamentId: 't1', categoryId: 'ws', matchNumber: 9 },
    ];
  });

  it('opens on the tournament start day, follows the channel, and stops following on leave', async () => {
    const wrapper = mountView();
    await flushPromises();
    const store = deps.store as { loadVenueDay: ReturnType<typeof vi.fn>; watchVenueDay: ReturnType<typeof vi.fn> };
    expect(store.loadVenueDay).toHaveBeenCalledWith('t1', '2026-12-05');
    expect(store.watchVenueDay).toHaveBeenCalledWith('t1');
    expect(deps.matchStore.subscribeAllMatches).toHaveBeenCalledWith('t1');
    wrapper.unmount();
    expect(deps.unwatch).toHaveBeenCalled();
    expect(deps.matchStore.unsubscribeAll).toHaveBeenCalled();
  });

  it('previews every category in order and lists what could not be planned, with the reason', async () => {
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="planner-preview"]').trigger('click');
    await flushPromises();
    const previewDay = (deps.store as { previewDay: ReturnType<typeof vi.fn> }).previewDay;
    expect(previewDay).toHaveBeenCalledWith('t1', '2026-12-05', expect.objectContaining({ categoryIds: ['ms', 'ws'], mode: 'sequential', matchDurationMinutes: 30, minRestMinutes: 15 }));
    const result = wrapper.get('[data-testid="planner-result"]').text();
    expect(result).toContain('1 matches would be planned.');
    expect(result).toMatch(/Women's Singles, \S+\|No free court time left in the plan window/);
    expect(result).not.toContain('NO_ELIGIBLE_SLOT');
    expect(wrapper.findAll('[data-testid="planner-suggestion"]').map((l) => l.text())).toEqual([expect.stringMatching(/^Women's Singles: \S+ could borrow idle courts\|$/)]);
  });

  it('sends the exact request value for each court-use state (two choices plus Borrow idle courts)', async () => {
    const wrapper = mountView();
    await flushPromises();
    const previewDay = (deps.store as { previewDay: ReturnType<typeof vi.fn> }).previewDay;
    const previewedMode = async (): Promise<unknown> => {
      await wrapper.get('[data-testid="planner-preview"]').trigger('click');
      await flushPromises();
      return (previewDay.mock.calls.at(-1) as [string, string, { mode: string }])[2].mode;
    };
    expect(wrapper.findComponent(Checkbox).exists()).toBe(false);
    expect(await previewedMode()).toBe('sequential');

    wrapper.getComponent(RadioGroup).vm.$emit('update:modelValue', 'split');
    await flushPromises();
    expect(wrapper.getComponent(Checkbox).props('modelValue')).toBe(false);
    expect(wrapper.get('[data-testid="planner-mode-hint"]').text()).toBe('Courts are shared out between categories and stay theirs.');
    expect(await previewedMode()).toBe('parallel_locked');

    wrapper.getComponent(Checkbox).vm.$emit('update:modelValue', true);
    await flushPromises();
    expect(wrapper.getComponent(RadioGroup).props('modelValue')).toBe('split');
    expect(wrapper.get('[data-testid="planner-mode-hint"]').text()).toBe('Courts are shared out; a category may borrow an idle one.');
    expect(await previewedMode()).toBe('parallel_flexible');

    wrapper.getComponent(RadioGroup).vm.$emit('update:modelValue', 'sequential');
    await flushPromises();
    expect(await previewedMode()).toBe('sequential');
  });

  it('plans only the category named in ?category= (from the Categories page)', async () => {
    deps.query = { category: 'ws' };
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="planner-preview"]').trigger('click');
    await flushPromises();
    const previewDay = (deps.store as { previewDay: ReturnType<typeof vi.fn> }).previewDay;
    expect(previewDay).toHaveBeenCalledWith('t1', '2026-12-05', expect.objectContaining({ categoryIds: ['ws'] }));
    deps.query = {};
  });

  it('applies the plan and says so', async () => {
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="planner-apply"]').trigger('click');
    await flushPromises();
    expect((deps.store as { generateDay: ReturnType<typeof vi.fn> }).generateDay).toHaveBeenCalledOnce();
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Schedule applied for 2026-12-05.');
    expect(wrapper.get('[data-testid="planner-result"]').text()).toContain('version 3');
  });

  it('drops the run result once the day changes after it (a move, take off the plan, or court time)', async () => {
    const store = deps.store as { venueDay: unknown; generateDay: ReturnType<typeof vi.fn> };
    store.generateDay.mockResolvedValueOnce({ venueDay: venueDay(3), unscheduled: [{ matchId: 'm9', categoryId: 'ws', reason: 'NO_ELIGIBLE_SLOT' }] });
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="planner-apply"]').trigger('click');
    store.venueDay = venueDay(3);
    await flushPromises();
    expect(wrapper.get('[data-testid="planner-result"]').text()).toContain('version 3');
    expect(wrapper.find('[data-testid="planner-unplaced"]').exists()).toBe(true);
    store.venueDay = venueDay(4);
    await flushPromises();
    expect(wrapper.get('[data-testid="planner-result"]').text()).not.toContain('version 3');
    expect(wrapper.find('[data-testid="planner-unplaced"]').exists()).toBe(false);
  });

  it('shows the re-check banner from the store and no second toast when a raced apply is refused', async () => {
    const store = deps.store as Record<string, unknown>;
    store.generateDay = vi.fn().mockImplementation(async () => {
      store.notice = { kind: 'refused', text: 'Someone else changed the schedule. Your change was re-checked and refused: Court 1 is taken' };
      throw new Error('Court 1 is taken');
    });
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="planner-apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="planner-notice"]').text()).toContain('re-checked and refused');
    expect(deps.showToast).not.toHaveBeenCalled();
  });

  it('draws the day from the ledger, puts preview ghosts on the grid, and toggles a lock', async () => {
    const store = deps.store as Record<string, unknown> & { setLocks: ReturnType<typeof vi.fn> };
    store.venueDay = { ...venueDay(2), slots: [{ matchId: 'm1', categoryId: 'ms', courtId: 'c1', startAt: '2026-12-05T15:00:00.000Z', endAt: '2026-12-05T15:30:00.000Z', locked: false, published: false, people: [] }], unscheduled: ['m2'] };
    const wrapper = mountView();
    await flushPromises();
    const grid = () => wrapper.getComponent(Grid);
    expect((grid().props('matches') as Array<{ id: string; courtId?: string }>).map((m) => [m.id, m.courtId])).toEqual([['m1', 'c1'], ['m2', undefined]]);

    await wrapper.get('[data-testid="planner-preview"]').trigger('click');
    await flushPromises();
    expect([...(grid().props('ghostIds') as Set<string>)]).toEqual(['m1']);
    expect((grid().props('matches') as Array<{ id: string }>).map((m) => m.id)).toEqual(['m2', 'm1']);

    grid().vm.$emit('toggle-lock', 'm1', true);
    await flushPromises();
    expect(store.setLocks).toHaveBeenCalledWith('t1', '2026-12-05', ['m1'], true);
  });

  it('publishes and unpublishes per category, with the count of draft changes', async () => {
    const slot = (matchId: string, categoryId: string, published: boolean) => ({
      matchId, categoryId, courtId: 'c1', startAt: '2026-12-05T15:00:00.000Z', endAt: '2026-12-05T15:30:00.000Z', locked: false, published, people: [],
    });
    const store = deps.store as Record<string, unknown>;
    store.venueDay = { ...venueDay(2), slots: [slot('m1', 'ms', false), slot('m2', 'ms', true), slot('m3', 'ws', true)] };
    const wrapper = mountView();
    await flushPromises();
    const row = (id: string) => wrapper.get(`[data-testid="publish-row-${id}"]`);
    expect(row('ms').text()).toContain("Men's Singles");
    expect(row('ms').text()).toContain('1 draft change');
    expect(row('ws').text()).toContain('No draft changes');
    expect(row('ws').get('[data-testid="publish-btn"]').attributes('disabled')).toBeDefined();
    await row('ms').get('[data-testid="publish-btn"]').trigger('click');
    await flushPromises();
    expect(store.publishDay).toHaveBeenCalledWith('t1', '2026-12-05', 'ms');
    expect(deps.showToast).toHaveBeenCalledWith('success', "Men's Singles published for 2026-12-05.");
    await row('ws').get('[data-testid="unpublish-btn"]').trigger('click');
    await flushPromises();
    expect(store.unpublishDay).toHaveBeenCalledWith('t1', '2026-12-05', 'ws');
  });

  it('opens the move dialog on the match the grid asks to move', async () => {
    const wrapper = mountView();
    await flushPromises();
    const dialog = () => wrapper.getComponent({ name: 'ScheduleMatchDialog' });
    expect(dialog().props('modelValue')).toBe(false);
    wrapper.getComponent({ name: 'ScheduleGridView' }).vm.$emit('move', 'm2');
    await flushPromises();
    expect(dialog().props('modelValue')).toBe(true);
    expect(dialog().props('match')).toMatchObject({ id: 'm2' });
    expect(dialog().props('day')).toBe('2026-12-05');
  });

  it('edits the court time of the day it shows', async () => {
    const wrapper = mountView();
    await flushPromises();
    const card = wrapper.getComponent({ name: 'CourtWindowsCard' });
    expect(card.props('tournamentId')).toBe('t1');
    expect(card.props('day')).toBe('2026-12-05');
    expect(card.props('venueDay')).toMatchObject({ version: 2 });
  });

  it('exports the day as it stands in the ledger, not the preview', async () => {
    (deps.store as Record<string, unknown>).venueDay = {
      ...venueDay(2),
      slots: [{ matchId: 'm1', categoryId: 'ms', courtId: 'c1', startAt: '2026-12-05T15:00:00.000Z', endAt: '2026-12-05T15:30:00.000Z', locked: false, published: false, people: [] }],
    };
    download.mockReset();
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="planner-export"]').trigger('click');
    expect(download).toHaveBeenCalledOnce();
    const [rows] = download.mock.calls[0] as [Array<{ courtName: string }>];
    expect(rows.map((r) => r.courtName)).toEqual(['Court 1']);
  });

  it('opens on today when the tournament started in the past', async () => {
    vi.setSystemTime(new Date(2026, 11, 8, 12));
    mountView();
    await flushPromises();
    expect((deps.store as { loadVenueDay: ReturnType<typeof vi.fn> }).loadVenueDay).toHaveBeenCalledWith('t1', '2026-12-08');
  });
});
