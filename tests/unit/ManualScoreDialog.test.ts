import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { ref } from 'vue';
import ManualScoreDialog from '@/features/tournaments/dialogs/ManualScoreDialog.vue';
import type { Category, Match, Tournament } from '@/types';

vi.mock('vuetify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vuetify')>()),
  useDisplay: () => ({ xs: ref(false) }),
}));

const mockDeps = vi.hoisted(() => ({
  submitManualScores: vi.fn(),
  recordWalkover: vi.fn(),
  showToast: vi.fn(),
  logMatchCompleted: vi.fn(),
}));

// E8: commands moved out of the old store into per-resource stores; they share the mock above.
vi.mock('@/stores/scoring', async () => ({ useScoringStore: (await import('@/stores/matches')).useMatchStore }));

vi.mock('@/stores/matches', () => ({
  useMatchStore: () => ({
    submitManualScores: mockDeps.submitManualScores,
    recordWalkover: mockDeps.recordWalkover,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

vi.mock('@/stores/activities', () => ({
  useActivityStore: () => ({
    logMatchCompleted: mockDeps.logMatchCompleted,
  }),
}));

vi.mock('@/composables/useMatchDisplay', () => ({
  useMatchDisplay: () => ({
    getMatchDisplayName: () => 'Quarterfinal 1',
  }),
}));

vi.mock('@/composables/useParticipantResolver', () => ({
  useParticipantResolver: () => ({
    getParticipantName: (registrationId?: string) => {
      if (registrationId === 'reg-1') return 'Player One';
      if (registrationId === 'reg-2') return 'Player Two';
      return 'Unknown';
    },
  }),
}));

const tournament = {
  id: 't1',
  name: 'Spring Open',
  format: 'single_elimination',
  status: 'active',
  startDate: new Date('2026-04-18T09:00:00.000Z'),
  endDate: new Date('2026-04-18T18:00:00.000Z'),
  settings: {
    minRestTimeMinutes: 15,
    matchDurationMinutes: 30,
    allowSelfRegistration: false,
    requireApproval: true,
    gamesPerMatch: 3,
    pointsToWin: 21,
    mustWinBy: 2,
    maxPoints: 30,
  },
  createdBy: 'admin-1',
  createdAt: new Date('2026-04-01T09:00:00.000Z'),
  updatedAt: new Date('2026-04-01T09:00:00.000Z'),
} as Tournament;

const category = {
  id: 'cat-1',
  tournamentId: 't1',
  name: 'Mixed Doubles',
  type: 'mixed_doubles',
  gender: 'mixed',
  ageGroup: 'open',
  format: 'single_elimination',
  createdAt: new Date('2026-04-01T09:00:00.000Z'),
  updatedAt: new Date('2026-04-01T09:00:00.000Z'),
} as Category;

const match = {
  id: 'm1',
  tournamentId: 't1',
  categoryId: 'cat-1',
  levelId: 'level-a',
  stageId: 'stage-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: {
    bracket: 'winners',
    round: 1,
    position: 1,
  },
  participant1Id: 'reg-1',
  participant2Id: 'reg-2',
  status: 'ready',
  scores: [],
  createdAt: new Date('2026-04-18T09:00:00.000Z'),
  updatedAt: new Date('2026-04-18T09:00:00.000Z'),
} as Match;

const mountDialog = (overrides: Partial<Match> = {}, modelValue = false) => shallowMount(ManualScoreDialog, {
  props: {
    modelValue,
    match: { ...match, ...overrides } as Match,
    tournamentId: 't1',
    tournament,
    categories: [category],
  },
  global: {
    stubs: {
      BaseDialog: {
        template: `
          <div class="base-dialog-stub">
            <slot />
            <slot name="actions" />
          </div>
        `,
      },
      WalkoverDialog: {
        name: 'WalkoverDialog',
        props: ['modelValue', 'match'],
        template: '<div class="walkover-dialog-stub" />',
      },
      'v-form': {
        template: '<form><slot /></form>',
      },
      'v-btn': {
        template: '<button @click="$emit(\'click\')"><slot /></button>',
      },
      'v-text-field': {
        props: ['modelValue', 'ariaLabel'],
        emits: ['update:modelValue', 'blur'],
        template: '<input :aria-label="ariaLabel" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value === \'\' ? \'\' : Number($event.target.value))" @blur="$emit(\'blur\')" />',
      },
      'v-chip': {
        template: '<div><slot /></div>',
      },
      'v-icon': {
        template: '<i><slot /></i>',
      },
      'v-spacer': true,
    },
  },
});

describe('ManualScoreDialog', () => {
  beforeEach(() => {
    mockDeps.submitManualScores.mockReset();
    mockDeps.recordWalkover.mockReset().mockResolvedValue(undefined);
    mockDeps.showToast.mockReset();
    mockDeps.logMatchCompleted.mockReset();
  });

  const open = async (overrides: Partial<Match> = {}) => {
    const wrapper = mountDialog(overrides);
    await wrapper.setProps({ modelValue: true });
    return wrapper;
  };

  const fill = async (wrapper: Awaited<ReturnType<typeof open>>, game: number, a: number, b: number): Promise<void> => {
    const p1 = wrapper.find(`input[aria-label="Game ${game}, Player One"]`);
    const p2 = wrapper.find(`input[aria-label="Game ${game}, Player Two"]`);
    await p1.setValue(String(a));
    await p2.setValue(String(b));
    await p2.trigger('blur');
  };

  const saveButton = (wrapper: Awaited<ReturnType<typeof open>>) => wrapper.findAll('button').find((b) => b.text() === 'Save Scores');

  it('fills the score rows when mounted already open (CP-049, issue 158)', () => {
    const wrapper = mountDialog({ scores: [{ score1: 21, score2: 15, isComplete: true }] } as Partial<Match>, true);
    expect((wrapper.find('input[aria-label="Game 1, Player One"]').element as HTMLInputElement).value).toBe('21');
  });

  it('opens the end-match-early dialog from the shared manual scoring actions', async () => {
    const wrapper = await open();

    expect(wrapper.findComponent({ name: 'WalkoverDialog' }).props('modelValue')).toBe(false);

    await wrapper.findAll('button').find((b) => b.text() === 'End match early')?.trigger('click');

    expect(wrapper.findComponent({ name: 'WalkoverDialog' }).props('modelValue')).toBe(true);
  });

  it('records a walkover or a retirement through the shared dialog flow', async () => {
    const wrapper = await open();

    await wrapper.findComponent({ name: 'WalkoverDialog' }).vm.$emit('confirm', 'reg-2', 'walkover');

    expect(mockDeps.recordWalkover).toHaveBeenCalledWith('t1', 'm1', 'reg-2', 'cat-1', 'level-a', 'no_show', undefined, 'walkover');
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'Walkover recorded. Player Two wins.');
    expect(wrapper.emitted('saved')).toHaveLength(1);
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]]);

    await wrapper.findComponent({ name: 'WalkoverDialog' }).vm.$emit('confirm', 'reg-1', 'retired');
    expect(mockDeps.recordWalkover).toHaveBeenLastCalledWith('t1', 'm1', 'reg-1', 'cat-1', 'level-a', 'withdrawal', undefined, 'retired');
    expect(mockDeps.showToast).toHaveBeenLastCalledWith('success', 'Retirement recorded. Player One wins.');
  });

  it.each([[25, 10], [30, 27], [21, 20], [31, 29]])('rejects %i-%i with the reason under the row and keeps Save disabled', async (a, b) => {
    const wrapper = await open();
    await fill(wrapper, 1, a, b);
    expect(wrapper.find('[data-testid="manual-row-1"]').text()).toMatch(/Game 1( is not finished|: \d+-\d+ is not a possible score)/);
    expect(saveButton(wrapper)?.attributes('disabled')).toBeDefined();
  });

  it('shows no error for a game still in play until Save is pressed (redesign PR 5b)', async () => {
    const wrapper = await open({ status: 'in_progress', scores: [{ gameNumber: 1, score1: 11, score2: 9, isComplete: false }] } as Partial<Match>);
    expect(wrapper.find('[data-testid="manual-row-1"]').text()).not.toMatch(/not finished/);
    expect(saveButton(wrapper)?.attributes('disabled')).toBeUndefined();
    await saveButton(wrapper)?.trigger('click');
    expect(wrapper.find('[data-testid="manual-row-1"]').text()).toMatch(/Game 1 is not finished/);
    expect(saveButton(wrapper)?.attributes('disabled')).toBeDefined();
    expect(mockDeps.submitManualScores).not.toHaveBeenCalled();
  });

  it('accepts real scores and saves only the games played', async () => {
    mockDeps.submitManualScores.mockResolvedValue(undefined);
    const wrapper = await open();
    await fill(wrapper, 1, 21, 19);
    await fill(wrapper, 2, 29, 27);
    expect(saveButton(wrapper)?.attributes('disabled')).toBeUndefined();
    await saveButton(wrapper)?.trigger('click');
    expect(mockDeps.submitManualScores).toHaveBeenCalledWith(
      't1',
      'm1',
      [
        { gameNumber: 1, score1: 21, score2: 19, isComplete: true, winnerId: 'reg-1' },
        { gameNumber: 2, score1: 29, score2: 27, isComplete: true, winnerId: 'reg-1' },
      ],
      'cat-1',
      'level-a',
    );
  });

  it('asks for a deciding game and refuses a game after the match was decided', async () => {
    const wrapper = await open();
    await fill(wrapper, 1, 21, 19);
    await fill(wrapper, 2, 19, 21);
    expect(wrapper.text()).toContain('Enter enough games for one side to win 2.');
    await fill(wrapper, 2, 21, 10);
    await fill(wrapper, 3, 21, 10);
    expect(wrapper.find('[data-testid="manual-row-3"]').text()).toContain('Game 3 was not needed. Clear it or correct games 1 and 2.');
  });

  it('shows the server reason when the save is refused', async () => {
    mockDeps.submitManualScores.mockRejectedValue(new Error('Game 1 is not finished.'));
    const wrapper = await open();
    await fill(wrapper, 1, 21, 19);
    await fill(wrapper, 2, 21, 15);
    await saveButton(wrapper)?.trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockDeps.showToast).toHaveBeenCalledWith('error', 'Score not saved. Game 1 is not finished.');
  });
});
