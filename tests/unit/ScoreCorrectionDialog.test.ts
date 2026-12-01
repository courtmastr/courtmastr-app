// Spec 04 (4b): the correction dialog's states come from the server's answer. It confirms exactly the list it was
// shown, offers the two draw choices, and never resubmits after a 412.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { ApiError } from '@/services/api';
import { outcomeOfError, revisionSummary, type CorrectionOutcome } from '@/features/scoring/correctionOutcome';
import ScoreCorrectionDialog from '@/features/scoring/components/ScoreCorrectionDialog.vue';

const deps = vi.hoisted(() => ({ correctResult: vi.fn(), listRevisions: vi.fn(), showToast: vi.fn() }));

vi.mock('@/stores/scoring', () => ({
  useScoringStore: () => ({ correctResult: deps.correctResult, listRevisions: deps.listRevisions }),
}));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ categories: [{ id: 'c1', name: "Men's Singles" }] }) }));
vi.mock('@/composables/useParticipantResolver', () => ({ useParticipantResolver: () => ({ getParticipantName: (id: string) => id }) }));

const match = {
  id: 'm1',
  categoryId: 'c1',
  round: 1,
  matchNumber: 1,
  status: 'completed',
  participant1Id: 'r1',
  participant2Id: 'r2',
  winnerId: 'r1',
  resultRevision: 2,
  scores: [
    { gameNumber: 1, score1: 21, score2: 10, isComplete: true, winnerId: 'r1' },
    { gameNumber: 2, score1: 21, score2: 12, isComplete: true, winnerId: 'r1' },
  ],
};
const config = { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 };

const affected = [
  { matchId: 'final', label: 'Final', status: 'on_court' as const, courtName: 'Court 1', score: '3-1' },
  { matchId: 'sf2', label: 'Semifinal 2', status: 'called' as const },
];

interface DialogVm {
  correctionReason: string;
  applyQuickReason: (reason: string) => void;
  choice: string | null;
  outcome: CorrectionOutcome | undefined;
  changedList: boolean;
  expectedRevision: number;
  editedScores: Array<{ score1: number; score2: number }>;
  submitCorrection: () => Promise<void>;
  startAgainFromCurrent: () => void;
  unchangedCorrection: boolean;
}

const mountDialog = () => {
  const wrapper = shallowMount(ScoreCorrectionDialog, {
    props: { modelValue: true, match, tournamentId: 't1', categoryId: 'c1', scoringConfig: config },
  });
  const vm = wrapper.vm as unknown as DialogVm;
  vm.correctionReason = 'Score flip';
  vm.editedScores[1].score2 = 19;
  return { wrapper, vm };
};

describe('ScoreCorrectionDialog (spec 04)', () => {
  beforeEach(() => {
    deps.correctResult.mockReset();
    deps.listRevisions.mockReset().mockResolvedValue([]);
    deps.showToast.mockReset();
  });

  it('sends the result revision it was opened at', async () => {
    deps.correctResult.mockResolvedValue({ kind: 'saved', redrawIds: [] });
    const { wrapper, vm } = mountDialog();
    await vm.submitCorrection();
    expect(deps.correctResult).toHaveBeenCalledWith('t1', 'm1', expect.objectContaining({ expectedRevision: 2, reason: 'Score flip' }), undefined);
    expect(wrapper.emitted('corrected')).toHaveLength(1);
  });

  it('unchanged scores are not sent: the winner follows the scores', async () => {
    const { wrapper, vm } = mountDialog();
    vm.editedScores[1].score2 = 12;
    await wrapper.vm.$nextTick();
    await vm.submitCorrection();
    expect(deps.correctResult).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="unchanged-scores"]').exists()).toBe(true);
  });

  it('a quick reason and the typed note are joined with a separator', async () => {
    deps.correctResult.mockResolvedValue({ kind: 'saved', redrawIds: [] });
    const { vm } = mountDialog();
    vm.applyQuickReason('Live Entry Error');
    vm.correctionReason = 'umpire sheet says 21-19';
    await vm.submitCorrection();
    expect(deps.correctResult.mock.calls[0][2]).toMatchObject({ reason: 'Live Entry Error: umpire sheet says 21-19' });

    vm.correctionReason = '';
    await vm.submitCorrection();
    expect(deps.correctResult.mock.calls[1][2]).toMatchObject({ reason: 'Live Entry Error' });
  });

  it('confirm state: echoes exactly the listed matches, and says when the list changed', async () => {
    const confirm: CorrectionOutcome = { kind: 'confirm', affected };
    deps.correctResult.mockResolvedValueOnce(confirm);
    const { vm } = mountDialog();
    await vm.submitCorrection();
    expect(vm.outcome).toEqual(confirm);
    expect(vm.changedList).toBe(false);

    const changed: CorrectionOutcome = { kind: 'confirm', affected: [...affected, { matchId: 'f2', label: 'Final 2', status: 'in_progress' as const }] };
    deps.correctResult.mockResolvedValueOnce(changed);
    await vm.submitCorrection();
    expect(deps.correctResult.mock.calls[1][2]).toMatchObject({ choice: 'confirm_reset', confirmedAffected: ['final', 'sf2'] });
    expect(vm.changedList).toBe(true);
    expect(vm.outcome).toEqual(changed);
  });

  it('choose state: needs a choice, sends it, and a blocked redraw clears that choice', async () => {
    const choose: CorrectionOutcome = { kind: 'choose', draws: [{ id: 'elim-s1', kind: 'elimination', name: 'Knockout' }], redrawBlocked: null };
    deps.correctResult.mockResolvedValueOnce(choose);
    const { vm } = mountDialog();
    await vm.submitCorrection();
    expect(vm.outcome?.kind).toBe('choose');

    await vm.submitCorrection(); // no choice yet: nothing sent
    expect(deps.correctResult).toHaveBeenCalledTimes(1);

    vm.choice = 'reopen_and_redraw';
    deps.correctResult.mockResolvedValueOnce({ ...choose, redrawBlocked: 'A match of the later draw has been called.' });
    await vm.submitCorrection();
    expect(deps.correctResult.mock.calls[1][2]).toMatchObject({ choice: 'reopen_and_redraw' });
    expect(vm.choice).toBeNull();
  });

  it('412: shows the current result and never resubmits by itself', async () => {
    const current = { number: 3, kind: 'official' as const, replaces: 2, games: [{ gameNumber: 1, score1: 19, score2: 21, isComplete: true }], reason: 'Umpire sheet', affectedMatchIds: [], source: 'correction' as const, recordedBy: 'u2', recordedAt: '2026-12-01T00:00:00Z' };
    deps.correctResult.mockResolvedValueOnce({ kind: 'stale', currentRevision: 3, current });
    const { wrapper, vm } = mountDialog();
    await vm.submitCorrection();
    await wrapper.vm.$nextTick();
    expect(deps.correctResult).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="stale-banner"]').exists()).toBe(true);

    await vm.submitCorrection(); // still stale: the send button is off
    expect(deps.correctResult).toHaveBeenCalledTimes(1);

    vm.startAgainFromCurrent();
    expect(vm.expectedRevision).toBe(3);
    expect(vm.editedScores[0]).toMatchObject({ score1: 19, score2: 21 });
    expect(vm.correctionReason).toBe('Score flip');
    expect(deps.correctResult).toHaveBeenCalledTimes(1);

    // "Unchanged" now means unchanged from revision 3, not from the result the dialog opened with.
    expect(vm.unchangedCorrection).toBe(true);
    vm.editedScores = match.scores.map((g) => ({ ...g }));
    await wrapper.vm.$nextTick();
    expect(vm.unchangedCorrection).toBe(false);
  });
});

describe('ScoreCorrectionDialog withdrawn result (spec 04)', () => {
  it('a 412 whose current revision is a void closes with "The result was withdrawn"', async () => {
    deps.correctResult.mockReset().mockResolvedValueOnce({ kind: 'stale', currentRevision: 3, current: { number: 3, kind: 'void', replaces: 2, reason: 'Reset', affectedMatchIds: [], source: 'reset', recordedBy: 'u2', recordedAt: '2026-12-01T00:00:00Z' } });
    deps.listRevisions.mockResolvedValue([]);
    deps.showToast.mockReset();
    const { wrapper, vm } = mountDialog();
    await vm.submitCorrection();
    vm.startAgainFromCurrent();
    expect(deps.showToast).toHaveBeenCalledWith('info', expect.stringContaining('The result was withdrawn'));
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]);
    expect(deps.correctResult).toHaveBeenCalledTimes(1);
  });
});

describe('outcomeOfError', () => {
  const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { status, title: code, code, ...extra });

  it('maps the problem codes to dialog states', () => {
    expect(outcomeOfError(problem(412, 'STALE_REVISION', { currentRevision: 4 }))).toEqual({ kind: 'stale', currentRevision: 4, current: null });
    expect(outcomeOfError(problem(409, 'DOWNSTREAM_STARTED', { affected }))).toEqual({ kind: 'confirm', affected });
    const draws = [{ id: 'levels-c1', kind: 'levels', name: 'Level brackets' }];
    const choose = outcomeOfError(problem(409, 'RESULTS_USED', { affectedDraws: draws, choices: ['reopen_and_redraw', 'record_and_keep_draw'] }));
    expect(choose).toEqual({ kind: 'choose', draws, redrawBlocked: null });
    const blocked = outcomeOfError(problem(409, 'LATER_STAGE_STARTED'), choose);
    expect(blocked).toMatchObject({ kind: 'choose', draws });
    expect(blocked.kind === 'choose' && blocked.redrawBlocked).toBeTruthy();
    expect(outcomeOfError(problem(422, 'WINNER_REQUIRED'))).toMatchObject({ kind: 'failed' });
  });

  it('summarises a revision', () => {
    expect(revisionSummary({ number: 2, kind: 'official', games: [{ gameNumber: 1, score1: 21, score2: 19, isComplete: true }], reason: 'Flip' })).toBe('Revision 2 · 21-19 · Flip');
    expect(revisionSummary({ number: 3, kind: 'void', reason: 'Reset' })).toBe('Revision 3 · Result withdrawn · Reset');
  });
});
