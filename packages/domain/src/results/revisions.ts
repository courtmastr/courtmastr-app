// Official result revisions and the "results already used" rule (competition core, slice 1).
// Revisions are numbered per contest and never edited: finalising writes revision 1, a correction writes n + 1 and
// names the one it replaces, a reset writes a void revision. Standings are computed from the current official
// revision, so a retried finalise can never credit points twice.

export type Side = 'A' | 'B';

export interface GamePoints {
  a: number;
  b: number;
}

export interface ResultRevision {
  contestId: string;
  number: number;
  kind: 'official' | 'void';
  winner?: Side;
  games?: GamePoints[];
  /** The revision this one replaces (null for the first). */
  replaces: number | null;
  reason?: string;
}

export type RevisionInput = Pick<ResultRevision, 'kind' | 'winner' | 'games' | 'reason'> & {
  /** The revision number the caller saw as current (null when it saw none): the write's condition. */
  expectedCurrent: number | null;
};

export type AppendRevisionResult =
  | { ok: true; revision: ResultRevision; revisions: ResultRevision[] }
  | { ok: false; code: 'ALREADY_FINAL' | 'STALE_REVISION'; current: number | null }
  | { ok: false; code: 'REASON_REQUIRED' | 'WINNER_REQUIRED' };

export const currentRevision = (revisions: readonly ResultRevision[]): ResultRevision | undefined =>
  revisions.reduce<ResultRevision | undefined>((top, r) => (!top || r.number > top.number ? r : top), undefined);

/** The result that counts: the current revision, unless it is a void. */
export const currentOfficial = (revisions: readonly ResultRevision[]): ResultRevision | undefined => {
  const top = currentRevision(revisions);
  return top?.kind === 'official' ? top : undefined;
};

/**
 * Append the next revision, conditional on the caller's view of the current one. A second finalise is ALREADY_FINAL;
 * a correction naming an old revision is STALE_REVISION with the current number. Replacing an official revision and
 * any void need a reason (a replay after a void does not), and an official revision needs a winner.
 */
export function appendRevision(contestId: string, revisions: readonly ResultRevision[], input: RevisionInput): AppendRevisionResult {
  const top = currentRevision(revisions);
  const current = top?.number ?? null;
  if (current !== input.expectedCurrent) {
    return { ok: false, code: input.expectedCurrent === null ? 'ALREADY_FINAL' : 'STALE_REVISION', current };
  }
  // An official result always names its winner; a walkover or retirement is a winner with no or partial games.
  if (input.kind === 'official' && !input.winner) return { ok: false, code: 'WINNER_REQUIRED' };
  // A reason is needed to replace an official result or to void one; finalising again after a void (a replay) needs none.
  if ((top?.kind === 'official' || input.kind === 'void') && !input.reason?.trim()) return { ok: false, code: 'REASON_REQUIRED' };
  const revision: ResultRevision = {
    contestId,
    number: (current ?? 0) + 1,
    kind: input.kind,
    ...(input.winner ? { winner: input.winner } : {}),
    ...(input.games ? { games: input.games } : {}),
    replaces: current,
    ...(input.reason ? { reason: input.reason } : {}),
  };
  return { ok: true, revision, revisions: [...revisions, revision] };
}

export type ContestStatus = 'not_needed' | 'pending' | 'ready' | 'called' | 'on_court' | 'in_progress' | 'completed';

/** A contest that may consume other results: a later knockout match fed by them. */
export interface ContestNode {
  id: string;
  status: ContestStatus;
  feederIds?: readonly string[];
  /** A grand-final reset: the contest exists only when its feeder is won by this side (the losers-bracket side). */
  neededWhen?: Side;
}

/** A later stage drawn from results (pool to knockout, levels): `sourceIds` were used, `matchIds` were drawn. */
export interface DrawNode {
  id: string;
  sourceIds: readonly string[];
  matchIds: readonly string[];
}

export interface UsedBy {
  contestId: string;
  /** Every contest downstream of the result, nearest first. */
  contests: ContestNode[];
  draws: DrawNode[];
}

const NOT_STARTED: readonly (ContestStatus | undefined)[] = ['not_needed', 'pending', 'ready'];
/** Unknown counts as started (undefined is not in the list): a contest whose status was not read never permits a reset or a redraw. */
const started = (status: ContestStatus | undefined): boolean => !NOT_STARTED.includes(status);

/** Which downstream contests (transitively, through feeders) and which draws consumed a contest's result. */
export function resultsUsedBy(contestId: string, contests: readonly ContestNode[], draws: readonly DrawNode[]): UsedBy {
  const out: ContestNode[] = [];
  const seen = new Set([contestId]);
  for (let frontier = [contestId]; frontier.length > 0; ) {
    const next = contests.filter((c) => !seen.has(c.id) && (c.feederIds ?? []).some((f) => frontier.includes(f)));
    for (const c of next) seen.add(c.id);
    out.push(...next);
    frontier = next.map((c) => c.id);
  }
  return { contestId, contests: out, draws: draws.filter((d) => d.sourceIds.includes(contestId)) };
}

export type CorrectionChoice = 'confirm_reset' | 'reopen_and_redraw' | 'record_and_keep_draw';

/** What must still hold when the correction is written: each status read, and the draws made from the result. */
export type CorrectionCondition =
  | { item: 'contest'; contestId: string; status: ContestStatus }
  | { item: 'draws'; sourceId: string; drawIds: string[] };

export type CorrectionDecision =
  | {
      decision: 'allowed';
      /** Contests that held the old winner: cleared (and released from their court when started). */
      resetContestIds: string[];
      /** Grand-final resets that are no longer needed. */
      voidContestIds: string[];
      /** Grand-final resets that are now needed. */
      activateContestIds: string[];
      redrawIds: string[];
      conditions: CorrectionCondition[];
    }
  | { decision: 'needs_organizer_choice'; code: 'DOWNSTREAM_STARTED' | 'RESULTS_USED'; choices: CorrectionChoice[]; affected: string[] }
  | { decision: 'refused'; code: 'LATER_STAGE_STARTED'; affected: string[] }
  /** A grand-final reset hangs off the contest and the winner changes, but `newWinner` was not given. */
  | { decision: 'refused'; code: 'WINNER_REQUIRED'; affected: string[] };

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/**
 * The correction rule. A result a later stage was drawn from is refused until an organizer chooses "reopen and
 * redraw" (only while no drawn match has been called, put on court or played, an unknown status counting as played)
 * or "record it and let the draw stand". Either way the feeder rule then applies: when the winner changes, every
 * downstream contest that holds the old winner is reset, and when one of them has started (called, on court, playing
 * or played) the organizer must confirm the exact list; a changed list asks again. A grand-final reset fed by the
 * corrected contest is activated or voided by the new winner instead of being reset.
 */
export function correctionDecision(input: {
  used: UsedBy;
  winnerChanges: boolean;
  /** The corrected winner; required when the winner changes and a grand-final reset hangs off the contest. */
  newWinner?: Side;
  contests: readonly ContestNode[];
  choice?: Exclude<CorrectionChoice, 'confirm_reset'>;
  confirmedAffected?: readonly string[];
}): CorrectionDecision {
  const { used, choice } = input;
  const status = new Map(input.contests.map((c) => [c.id, c.status]));
  let redrawIds: string[] = [];
  if (used.draws.length > 0) {
    if (!choice) return { decision: 'needs_organizer_choice', code: 'RESULTS_USED', choices: ['reopen_and_redraw', 'record_and_keep_draw'], affected: used.draws.map((d) => d.id) };
    if (choice === 'reopen_and_redraw') {
      const playing = used.draws.flatMap((d) => d.matchIds).filter((id) => started(status.get(id)));
      if (playing.length > 0) return { decision: 'refused', code: 'LATER_STAGE_STARTED', affected: playing };
      redrawIds = used.draws.map((d) => d.id);
    }
  }

  const reset: string[] = [];
  const voided: string[] = [];
  const activated: string[] = [];
  if (input.winnerChanges) {
    const grandFinals = used.contests.filter((c) => c.neededWhen && (c.feederIds ?? []).includes(used.contestId)).map((c) => c.id);
    if (grandFinals.length > 0 && !input.newWinner) return { decision: 'refused', code: 'WINNER_REQUIRED', affected: grandFinals };
    // The direct children hold the changed winner; below them, a child holds it only through a completed feeder.
    // Repeated until nothing is added, so the answer does not depend on the order of `contests`.
    const holders = new Set([used.contestId]);
    const done = new Set<string>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of used.contests) {
        if (done.has(c.id) || !(c.feederIds ?? []).some((f) => holders.has(f))) continue;
        done.add(c.id);
        grew = true;
        if (grandFinals.includes(c.id)) {
          if (input.newWinner === c.neededWhen) {
            if (c.status === 'not_needed') activated.push(c.id);
            else reset.push(c.id);
          } else if (c.status !== 'not_needed') voided.push(c.id);
          continue;
        }
        if (c.status === 'not_needed') continue;
        reset.push(c.id);
        if (c.status === 'completed') holders.add(c.id);
      }
    }
  }
  const affected = [...reset, ...voided].filter((id) => started(status.get(id)));
  if (affected.length > 0 && !sameSet(affected, input.confirmedAffected ?? [])) {
    return { decision: 'needs_organizer_choice', code: 'DOWNSTREAM_STARTED', choices: ['confirm_reset'], affected };
  }
  const drawnIds = used.draws.flatMap((d) => d.matchIds);
  const read = [...used.contests.map((c) => c.id), ...drawnIds].filter((id, i, all) => all.indexOf(id) === i && status.has(id));
  return {
    decision: 'allowed',
    resetContestIds: reset,
    voidContestIds: voided,
    activateContestIds: activated,
    redrawIds,
    conditions: [
      ...read.map((contestId): CorrectionCondition => ({ item: 'contest', contestId, status: status.get(contestId) as ContestStatus })),
      { item: 'draws', sourceId: used.contestId, drawIds: used.draws.map((d) => d.id) },
    ],
  };
}
