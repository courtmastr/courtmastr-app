import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import type { Category, Match, Player, Registration } from '@/types';
import CategoryRegistrationStats from '@/features/tournaments/components/CategoryRegistrationStats.vue';

const runtime = {
  categories: [] as Category[],
  registrations: [] as Registration[],
  players: [] as Player[],
  matches: [] as Match[],
};

const mockDeps = vi.hoisted(() => ({
  toggleCategoryCheckin: vi.fn(),
  showToast: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mockDeps.routerPush }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    categories: runtime.categories,
    toggleCategoryCheckin: mockDeps.toggleCategoryCheckin,
  }),
}));

vi.mock('@/stores/registrations', () => ({
  useRegistrationStore: () => ({
    registrations: runtime.registrations,
    players: runtime.players,
  }),
}));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    matches: runtime.matches,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

const PassThroughStub = defineComponent({
  template: '<div><slot /><slot name="append" /><slot name="prepend" /></div>',
});

const VMenuStub = defineComponent({
  template: '<div><slot name="activator" :props="{}" /><slot /></div>',
});

const VTooltipStub = defineComponent({
  template: '<div><slot name="activator" :props="{}" /><slot /></div>',
});

const VBtnStub = defineComponent({
  props: {
    disabled: {
      type: Boolean,
      default: false,
    },
    ariaLabel: {
      type: String,
      default: '',
    },
  },
  emits: ['click'],
  template: '<button :disabled="disabled" :aria-label="ariaLabel" @click="$emit(\'click\')"><slot /></button>',
});

const VListItemStub = defineComponent({
  props: {
    title: {
      type: String,
      default: '',
    },
    disabled: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['click'],
  template: '<button :disabled="disabled" @click="$emit(\'click\')">{{ title }}<slot /></button>',
});

const baseDate = new Date('2026-02-27T09:00:00.000Z');

const makeCategory = (overrides: Partial<Category> = {}): Category => ({
  id: 'cat-1',
  tournamentId: 't-1',
  name: 'Open Category',
  type: 'singles',
  gender: 'open',
  ageGroup: 'open',
  format: 'pool_to_elimination',
  seedingEnabled: false,
  status: 'setup',
  createdAt: baseDate,
  updatedAt: baseDate,
  ...overrides,
});

const makeRegistration = (
  id: string,
  status: Registration['status'] = 'approved'
): Registration => ({
  id,
  tournamentId: 't-1',
  categoryId: 'cat-1',
  participantType: 'player',
  playerId: `p-${id}`,
  status,
  registeredBy: 'admin-1',
  registeredAt: baseDate,
});

const makeMatch = (id: string, overrides: Partial<Match> = {}): Match => ({
  id,
  tournamentId: 't-1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: {
    bracket: 'winners',
    round: 1,
    position: 1,
  },
  status: 'ready',
  scores: [],
  createdAt: baseDate,
  updatedAt: baseDate,
  ...overrides,
});

const mountComponent = (): VueWrapper =>
  mount(CategoryRegistrationStats, {
    props: {
      tournamentId: 't-1',
      expandedPoolCategoryIds: [],
    },
    global: {
      stubs: {
        VRow: PassThroughStub,
        VCol: PassThroughStub,
        VCard: PassThroughStub,
        VCardTitle: PassThroughStub,
        VCardSubtitle: PassThroughStub,
        VCardText: PassThroughStub,
        VCardActions: PassThroughStub,
        VDivider: true,
        VIcon: true,
        VChip: PassThroughStub,
        VMenu: VMenuStub,
        VList: PassThroughStub,
        VListItem: VListItemStub,
        VAlert: PassThroughStub,
        VProgressLinear: true,
        VTooltip: VTooltipStub,
        VBtn: VBtnStub,
      },
    },
  });

const getPrimaryActionButton = (wrapper: VueWrapper) =>
  wrapper.find('.card-primary-actions button');

describe('CategoryRegistrationStats primary CTA behavior', () => {
  beforeEach(() => {
    runtime.categories = [];
    runtime.registrations = [];
    runtime.players = [];
    runtime.matches = [];
    mockDeps.toggleCategoryCheckin.mockReset().mockResolvedValue(undefined);
    mockDeps.showToast.mockReset();
    mockDeps.routerPush.mockReset();
  });

  it('shows level creation CTA when pool play is complete and levels are not started', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Pool A',
        format: 'pool_to_elimination',
        // Regression case: pool generation writes stageId to pool stage.
        stageId: 10,
        poolStageId: 10,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'completed',
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.exists()).toBe(true);
    expect(actionButton.text()).toContain('Setup & Generate Levels');

    await actionButton.trigger('click');
    expect(wrapper.emitted('create-levels')?.[0]).toEqual(['cat-1']);
  });

  it('shows generate levels CTA when pool play is complete and leveling is configured', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Pool B',
        format: 'pool_to_elimination',
        poolStageId: 10,
        levelingStatus: 'configured',
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'completed',
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Generate Levels');

    await actionButton.trigger('click');
    expect(wrapper.emitted('create-levels')?.[0]).toEqual(['cat-1']);
  });

  it('shows level scheduling CTA once level matches exist after pool completion', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Pool C',
        format: 'pool_to_elimination',
        poolStageId: 10,
        levelingStatus: 'generated',
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'completed',
      }),
      makeMatch('m-level-1', {
        levelId: 'level-1',
        status: 'ready',
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Schedule matches');

    await actionButton.trigger('click');
    expect(wrapper.emitted('schedule-times')?.[0]?.[0]).toMatchObject({ id: 'cat-1' });
    expect(wrapper.emitted('create-levels')).toBeUndefined();
  });

  it('uses pool-play CTA for round-robin categories before completion', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Round Robin',
        format: 'round_robin',
        poolStageId: 20,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'ready',
        plannedStartAt: baseDate,
        publishedAt: baseDate,
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Open Match Control');

    await actionButton.trigger('click');
    expect(mockDeps.routerPush).toHaveBeenCalledWith({ name: 'match-control', params: { tournamentId: 't-1' } });
  });

  it('shows the generate CTA for a ready single-elimination category before bracket creation (QA-08)', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Singles',
        format: 'single_elimination',
        poolStageId: null,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Generate Bracket');
    await actionButton.trigger('click');
    expect(wrapper.emitted('generate-bracket')?.[0]).toEqual(['cat-1']);
  });

  it('keeps Setup Category while a category has fewer than two ready entries', () => {
    runtime.categories = [makeCategory({ name: 'Singles', format: 'single_elimination', poolStageId: null })];
    runtime.registrations = [makeRegistration('r1')];

    const wrapper = mountComponent();
    expect(getPrimaryActionButton(wrapper).text()).toContain('Setup Category');
  });

  it('shows publish CTA for single-elimination categories once elimination matches are scheduled', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Singles',
        format: 'single_elimination',
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-elim-1', {
        status: 'ready',
        plannedStartAt: baseDate,
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Publish schedule');

    await actionButton.trigger('click');
    expect(wrapper.emitted('publish-schedule')?.[0]?.[0]).toMatchObject({ id: 'cat-1' });
  });

  it('shows the generate-pools CTA before the pool stage exists (QA-08)', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Pool Setup',
        format: 'pool_to_elimination',
        poolStageId: null,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Generate Pools');
    expect(actionButton.text()).not.toContain('Setup');
    await actionButton.trigger('click');
    expect(wrapper.emitted('generate-bracket')?.[0]).toEqual(['cat-1']);
  });

  it('shows pool scheduling CTA when pool stage exists but matches are not generated yet', () => {
    runtime.categories = [
      makeCategory({
        name: 'Pool Schedule',
        format: 'pool_to_elimination',
        stageId: 10,
        poolStageId: 10,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Schedule matches');
  });

  it('shows pool publish CTA when pool matches are scheduled but not published', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Pool Publish',
        format: 'pool_to_elimination',
        poolStageId: 10,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'ready',
        plannedStartAt: baseDate,
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Publish schedule');

    await actionButton.trigger('click');
    expect(wrapper.emitted('publish-schedule')?.[0]?.[0]).toMatchObject({ id: 'cat-1' });
  });

  it('shows level publish CTA when level matches are scheduled but not published', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Level Publish',
        format: 'pool_to_elimination',
        poolStageId: 10,
        levelingStatus: 'generated',
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'completed',
      }),
      makeMatch('m-level-1', {
        levelId: 'level-1',
        status: 'ready',
        plannedStartAt: baseDate,
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Publish schedule');

    await actionButton.trigger('click');
    expect(wrapper.emitted('publish-schedule')?.[0]?.[0]).toMatchObject({ id: 'cat-1' });
  });

  it('keeps level publish CTA when only placeholder level matches remain unscheduled', () => {
    runtime.categories = [
      makeCategory({
        name: 'Level Publish With Placeholder',
        format: 'pool_to_elimination',
        poolStageId: 10,
        levelingStatus: 'generated',
      }),
    ];
    runtime.registrations = [
      makeRegistration('r1'),
      makeRegistration('r2'),
      makeRegistration('r3'),
      makeRegistration('r4'),
    ];
    runtime.matches = [
      makeMatch('m-pool-1', {
        groupId: 'g-1',
        status: 'completed',
      }),
      makeMatch('m-level-1', {
        levelId: 'level-1',
        participant1Id: 'r1',
        participant2Id: 'r2',
        status: 'ready',
        plannedStartAt: baseDate,
      }),
      makeMatch('m-level-2', {
        levelId: 'level-1',
        participant1Id: 'r3',
        participant2Id: 'r4',
        status: 'ready',
        plannedStartAt: baseDate,
      }),
      makeMatch('m-level-placeholder', {
        levelId: 'level-1',
        participant1Id: 'r1',
        participant2Id: undefined,
        status: 'ready',
        plannedStartAt: undefined,
      }),
    ];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Publish schedule');
  });

  it('shows bracket CTA when elimination stage already exists', async () => {
    runtime.categories = [
      makeCategory({
        name: 'Elimination',
        format: 'pool_to_elimination',
        poolStageId: 10,
        eliminationStageId: 77,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Open Match Control');

    await actionButton.trigger('click');
    expect(mockDeps.routerPush).toHaveBeenCalledWith({ name: 'match-control', params: { tournamentId: 't-1' } });
  });

  it('shows results CTA for completed categories', () => {
    runtime.categories = [
      makeCategory({
        name: 'Completed',
        format: 'single_elimination',
        status: 'completed',
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('View results');
  });

  it('reads "In play" for a knockout category with a published schedule and a match on court (T-19)', () => {
    runtime.categories = [
      makeCategory({ name: "Men's Singles", format: 'single_elimination', stageId: 5, maxParticipants: 32 }),
    ];
    runtime.registrations = Array.from({ length: 8 }, (_, i) => makeRegistration(`r${i}`));
    // brackets-manager gives knockout matches a group id ("0"): they must not count as pool matches.
    runtime.matches = [
      makeMatch('m1', { groupId: '0', participant1Id: 'r0', participant2Id: 'r1', status: 'ready', courtId: 'c1', plannedStartAt: baseDate, scheduleStatus: 'published', publishedAt: baseDate }),
      makeMatch('m2', { groupId: '0', matchNumber: 2, participant1Id: 'r2', participant2Id: 'r3', status: 'scheduled', plannedStartAt: baseDate, scheduleStatus: 'published', publishedAt: baseDate }),
    ];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('In play');
    expect(wrapper.text()).not.toContain('Not scheduled');
    expect(getPrimaryActionButton(wrapper).text()).toContain('Open Match Control');
    // Readiness uses the draw size, not the cap.
    expect(wrapper.text()).toContain('8 / 8');
  });

  it('shows the entry count only for a category without a cap or draw', () => {
    runtime.categories = [makeCategory({ name: 'Open', format: 'single_elimination', maxParticipants: undefined })];
    runtime.registrations = [makeRegistration('r1')];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('1 entry');
    expect(wrapper.text()).not.toContain('∞');
  });

  it('counts people for Players, a doubles pair as two', () => {
    runtime.categories = [makeCategory({ name: 'Doubles', format: 'single_elimination' })];
    runtime.registrations = [
      { ...makeRegistration('r1'), playerId: 'p1', partnerPlayerId: 'p2' },
      { ...makeRegistration('r2'), playerId: 'p3', partnerPlayerId: 'p4' },
    ];

    const wrapper = mountComponent();
    expect(wrapper.find('[data-testid="category-count-players"]').text()).toBe('4 Players');
    expect(wrapper.find('[data-testid="category-count-seeded"]').text()).toContain('Seeded');
  });

  it('shows single-elimination schedule CTA when bracket exists but matches are not yet scheduled', () => {
    runtime.categories = [
      makeCategory({
        name: 'Singles Schedule',
        format: 'single_elimination',
        stageId: 55,
      }),
    ];
    runtime.registrations = [makeRegistration('r1'), makeRegistration('r2')];

    const wrapper = mountComponent();
    const actionButton = getPrimaryActionButton(wrapper);

    expect(actionButton.text()).toContain('Schedule matches');
  });
});
