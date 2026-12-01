// Result corrections and match resets (spec 04, DDB 5.1). A correction appends a result revision; the domain decides
// what it may change (packages/domain results: resultsUsedBy, correctionDecision) and the brackets-manager mechanics
// below apply the decision. Only this match's own downstream subtree, found through bracket links, is touched.
import type { Schema } from '@courtmastr/api-types';
import { correctionDecision, finalizeGameScores, gamesWon, resultsUsedBy, type ContestNode, type CorrectionDecision, type DrawNode, type ResultRevision, type Side } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { bracketKeys, scopeOf } from '../data/bracket/scope';
import type { CategoryRecord } from '../data/repositories';
import type { Item } from '../data/table';
import type { Transaction } from '../data/transaction';
import { withIdempotency, json } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { notificationItem, usersOfRegistrations } from '../workspace/notifications';
import { matchParticipantNames } from '../workspace/stats';
import { venueOf } from '../workspace/venues';
import { BracketSession, withScopeRetry } from './bracket-session';
import { deleteEliminationStage, deleteLevelBracket } from './bracket-service';
import { syncMatchStates } from './bracket-sync';
import { holdsFloor, releaseHeld } from './floor';
import { firstGame, isFinal, matchToApi, refreshQueue, resultRevisionOf, type MatchStateRecord } from './match-state';
import {
  affectedRows,
  assertResultRevision,
  backfilledChain,
  backfillRevision,
  contestsOf,
  contestStatus,
  needsBackfill,
  nextRevision,
  putRevision,
  revisionToApi,
  sidesOf,
  type RevisionItem,
} from './results';
import { commandAudit, loadCategory, loadTournament, resolveMatchRef, scoringConfigFor } from './support';
import { sessionResultHook } from '../league/session';

/** Spec 04 risk 1: void revisions ride in the finalize transaction, so a correction voids at most this many matches. */
const MAX_VOIDS = 20;

/**
 * Downstream bracket matches fed by `bracketMatchId` (winner and loser paths), each before the matches it feeds, and
 * the links walked (bracket match -> the matches it feeds).
 */
const downstreamOf = async (session: BracketSession, bracketMatchId: string): Promise<{ order: string[]; links: Map<string, string[]> }> => {
  // Round-robin matches feed nothing: brackets-manager's nextMatches would return the next round of the group, which
  // is exactly the "every match of the participant" reversal of COR-01. Only elimination stages have bracket links.
  const links = new Map<string, string[]>();
  const record = session.store.records('match').find((m) => String(m.id) === bracketMatchId);
  const stage = record ? session.store.records('stage').find((s) => String(s.id) === String(record.stage_id)) : undefined;
  if (!stage || (stage.type !== 'single_elimination' && stage.type !== 'double_elimination')) return { order: [], links };
  const manager = session.manager();
  const pending = [bracketMatchId];
  while (pending.length > 0) {
    const id = pending.shift() as string;
    if (links.has(id)) continue;
    let next: string[] = [];
    try {
      next = (await manager.find.nextMatches(session.bracketMatchRecordId(id))).map((m) => String(m.id));
    } catch {
      next = []; // round-robin matches and finals have no next match
    }
    links.set(id, next);
    pending.push(...next);
  }
  // Topological order (a match before every match it feeds), so the reversed list resets leaves first. A plain walk
  // order is not enough in double elimination, where the loser path rejoins the grand final (CP-153).
  const postOrder: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const next of links.get(id) ?? []) visit(next);
    postOrder.push(id);
  };
  visit(bracketMatchId);
  return { order: postOrder.reverse().filter((id) => id !== bracketMatchId), links };
};

const hasStarted = (ms: MatchStateRecord): boolean => ms.status === 'in_progress' || (isFinal(ms.status) && ms.bye !== true);
const isPlayedFinal = (ms: MatchStateRecord): boolean => (ms.status === 'completed' || ms.status === 'walkover') && ms.bye !== true;

/** Back to "not played": scores and pinned rules cleared, court released, queue rejoined. lastSeq is kept so late events stay stale. */
const clearedState = (ms: MatchStateRecord, now: string, keepCourt: boolean): MatchStateRecord => {
  const { completedAt: _c, startedAt: _s, walkoverReason: _w, earlyEnd: _e, scoringRules: _r, courtId, ...rest } = ms;
  return refreshQueue(
    {
      ...rest,
      ...(keepCourt && courtId ? { courtId } : {}),
      status: keepCourt && courtId ? 'ready' : 'scheduled',
      winnerId: null,
      scores: [firstGame()],
      updatedAt: now,
    },
    now,
  );
};

const resetBracketMatch = async (session: BracketSession, bracketMatchId: string): Promise<void> => {
  const record = session.store.records('match').find((m) => String(m.id) === bracketMatchId);
  if (!record || (record.status as number) < 4) return;
  const stage = session.store.records('stage').find((s) => String(s.id) === String(record.stage_id));
  if (stage?.type === 'round_robin') {
    // Archived round-robin matches cannot be reset through brackets-manager; nothing depends on them, so the result
    // is cleared on the record (status 2 = ready).
    const clear = (opponent: unknown): unknown => (opponent && typeof opponent === 'object' ? { id: (opponent as { id: unknown }).id } : opponent);
    session.store.update('match', record.id, { ...record, status: 2, opponent1: clear(record.opponent1), opponent2: clear(record.opponent2) });
    return;
  }
  // reset.matchResults keeps the game counts (opponent.score), so a reset match would still read as Running: its
  // previous matches stay archived and resetting one of them is refused ("The match is locked."). The match goes
  // back to not played anyway (clearedState, or the corrected result written next), so its counts are dropped first.
  const unscored = (opponent: unknown): unknown => {
    if (!opponent || typeof opponent !== 'object') return opponent;
    const { score: _score, ...rest } = opponent as Record<string, unknown>;
    return rest;
  };
  session.store.update('match', record.id, { ...record, opponent1: unscored(record.opponent1), opponent2: unscored(record.opponent2) });
  try {
    await session.manager().reset.matchResults(record.id);
  } catch (err) {
    throw new ApiError(409, 'BRACKET_LOCKED', { detail: `The bracket refused the reset: ${(err as Error).message}` });
  }
};

// ------------------------------------------------------------------ the decision

interface DrawInfo {
  readonly node: DrawNode;
  readonly kind: 'elimination' | 'levels';
  readonly name: string;
  readonly matches: MatchStateRecord[];
}

/** The draws made from the pool stage of `ms` (decision 11): the category elimination stage or the level brackets. */
const drawsOf = async (ctx: RequestContext, session: BracketSession, category: CategoryRecord, ms: MatchStateRecord): Promise<DrawInfo[]> => {
  const drawIds = session.usedStages[ms.stageId] ?? [];
  if (drawIds.length === 0) return [];
  const sourceIds = session.matchStates().filter((m) => m.stageId === ms.stageId).map((m) => m.apiMatchId);
  const out: DrawInfo[] = [];
  for (const drawId of drawIds) {
    if (drawId.startsWith('elim-')) {
      const stageId = drawId.slice('elim-'.length);
      const matches = session.matchStates().filter((m) => m.stageId === stageId);
      const name = String(session.store.records('stage').find((s) => String(s.id) === stageId)?.name ?? `${category.name} elimination`);
      out.push({ node: { id: drawId, sourceIds, matchIds: matches.map((m) => m.apiMatchId) }, kind: 'elimination', name, matches });
    } else if (drawId.startsWith('levels-')) {
      // Read without the level scopes' locks (spec 04 risk 3): a level match called meanwhile is caught by the
      // delete's own refusal.
      const levels = (await ctx.deps.repos.levels.list(session.tournamentId, category.id)).filter((l) => l.stageId);
      const sessions = await Promise.all(levels.map((l) => BracketSession.load(ctx.deps.table, session.tournamentId, scopeOf(category.id, l.id))));
      const matches = sessions.flatMap((s) => s.matchStates());
      out.push({ node: { id: drawId, sourceIds, matchIds: matches.map((m) => m.apiMatchId) }, kind: 'levels', name: `${category.name} level brackets`, matches });
    }
  }
  return out;
};

interface Impact {
  readonly decision: Extract<CorrectionDecision, { decision: 'allowed' }>;
  readonly order: string[];
  readonly contests: ContestNode[];
  readonly draws: DrawInfo[];
}

/** Runs the domain's correction rule over this match's subtree and draws; throws the organizer-choice problems. */
const impactOf = async (
  ctx: RequestContext,
  session: BracketSession,
  category: CategoryRecord,
  ms: MatchStateRecord,
  input: { winnerChanges: boolean; newWinner?: Side; choice?: Schema<'CorrectionChoice'>; confirmedAffected?: readonly string[] },
): Promise<Impact> => {
  const { order, links } = await downstreamOf(session, ms.bracketMatchId);
  const contests = contestsOf(session, ms.bracketMatchId, links);
  const draws = await drawsOf(ctx, session, category, ms);
  const drawn = draws.flatMap((d) => d.matches);
  const allContests: ContestNode[] = [...contests, ...drawn.map((m) => ({ id: m.apiMatchId, status: contestStatus(m) }))];
  const used = resultsUsedBy(ms.apiMatchId, contests, draws.map((d) => d.node));
  const choice = input.choice === 'confirm_reset' ? undefined : input.choice;
  const decision = correctionDecision({
    used,
    winnerChanges: input.winnerChanges,
    ...(input.newWinner ? { newWinner: input.newWinner } : {}),
    contests: allContests,
    ...(choice ? { choice } : {}),
    ...(input.confirmedAffected ? { confirmedAffected: input.confirmedAffected } : {}),
  });
  if (decision.decision === 'allowed') return { decision, order, contests, draws };

  const byId = new Map([...session.matchStates(), ...drawn].map((m) => [m.apiMatchId, m]));
  const rows = async (ids: readonly string[]): Promise<Schema<'AffectedMatch'>[]> => {
    const matches = ids.map((id) => byId.get(id)).filter((m): m is MatchStateRecord => Boolean(m));
    const venueId = await venueOf(ctx, session.tournamentId);
    const [names, courts] = await Promise.all([matchParticipantNames(ctx, session.tournamentId, matches), ctx.deps.repos.courts.list(venueId)]);
    return affectedRows(matches, names, new Map(courts.map((c) => [c.id, c.name])));
  };
  if (decision.decision === 'needs_organizer_choice' && decision.code === 'RESULTS_USED') {
    throw new ApiError(409, 'RESULTS_USED', {
      detail: 'A later draw was made from these results. Choose to reopen and redraw, or to record the change and keep the draw.',
      extensions: { choices: decision.choices, affectedDraws: draws.map((d) => ({ id: d.node.id, kind: d.kind, name: d.name })) },
    });
  }
  if (decision.decision === 'needs_organizer_choice') {
    throw new ApiError(409, 'DOWNSTREAM_STARTED', {
      detail: 'This changes matches that have started. Confirm the list to reset them.',
      extensions: { choices: decision.choices, affected: await rows(decision.affected) },
    });
  }
  if (decision.code === 'LATER_STAGE_STARTED') {
    throw new ApiError(409, 'LATER_STAGE_STARTED', { detail: 'A match of the later draw has been called or played; it can no longer be redrawn.', extensions: { affected: await rows(decision.affected) } });
  }
  throw errors.unprocessable('WINNER_REQUIRED', 'The corrected result must name a winner.');
};

/** Decision 12, step 1: delete the drawn stage or level brackets (refused once a drawn match has started). */
const redraw = async (ctx: RequestContext, tournamentId: string, category: CategoryRecord, draws: readonly DrawInfo[]): Promise<void> => {
  const noResponse = (_tx: Transaction): void => undefined;
  try {
    for (const draw of draws) {
      if (draw.kind === 'elimination') {
        await deleteEliminationStage(ctx, { tournamentId, categoryId: category.id, respond: noResponse });
      } else {
        for (const level of (await ctx.deps.repos.levels.list(tournamentId, category.id)).filter((l) => l.stageId)) {
          await deleteLevelBracket(ctx, { tournamentId, categoryId: category.id, levelId: level.id, respond: noResponse });
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === 'MATCHES_IN_PROGRESS') {
      throw new ApiError(409, 'LATER_STAGE_STARTED', { detail: 'A match of the later draw has started; it can no longer be redrawn.', extensions: { affected: [] } });
    }
    throw err;
  }
};

// ------------------------------------------------------------------ applying it

interface Applied {
  readonly voids: RevisionItem[];
  readonly releases: MatchStateRecord[];
  /** Matches whose people were withdrawn (both sides as they were). */
  readonly withdrawn: MatchStateRecord[];
}

const NOTHING_APPLIED: Applied = { voids: [], releases: [], withdrawn: [] };

/** The revisions a match gets when it is voided: its backfilled revision 1 first when it predates revisions. */
const voidRevisions = async (ctx: RequestContext, tournamentId: string, ms: MatchStateRecord, reason: string, source: RevisionItem['source']): Promise<RevisionItem[]> => {
  const sides = await sidesOf(ctx, tournamentId, ms);
  const backfill = needsBackfill(ms) ? [backfillRevision(ms, sides, ctx.now.toISOString())] : [];
  const chain: ResultRevision[] | undefined = backfill.length > 0 ? backfilledChain(ms) : undefined;
  const expected = backfill.length > 0 ? 1 : resultRevisionOf(ms);
  return [...backfill, nextRevision(ctx, ms, { kind: 'void', expectedCurrent: expected, source, sides, reason }, chain)];
};

/** Resets every downstream holder of the old result the decision names, leaves first; voids the final ones. */
const applyResets = async (ctx: RequestContext, session: BracketSession, impact: Impact, reason: string, now: string): Promise<Applied> => {
  const ids = new Set([...impact.decision.resetContestIds, ...impact.decision.voidContestIds]);
  const voids: RevisionItem[] = [];
  const releases: MatchStateRecord[] = [];
  const withdrawn: MatchStateRecord[] = [];
  let voided = 0;
  for (const bracketMatchId of [...impact.order].reverse()) {
    const state = session.matchState(bracketMatchId);
    if (!state || !ids.has(state.apiMatchId)) continue;
    if (holdsFloor(state)) releases.push(state);
    if (!hasStarted(state) && !holdsFloor(state)) continue; // a waiting match is re-paired by the sync
    withdrawn.push(state);
    let number = state.resultRevision;
    if (isPlayedFinal(state)) {
      voided += 1;
      if (voided > MAX_VOIDS) throw errors.conflict('CORRECTION_TOO_LARGE', `This correction would reset more than ${MAX_VOIDS} played matches. Reset the later round first.`);
      const written = await voidRevisions(ctx, session.tournamentId, state, reason, 'correction');
      voids.push(...written);
      number = (written.at(-1) as RevisionItem).number;
    }
    await resetBracketMatch(session, bracketMatchId);
    const cleared = clearedState(state, now, false);
    session.setMatchState(number === undefined ? cleared : { ...cleared, resultRevision: number });
  }
  return { voids, releases, withdrawn };
};

/** "Still as read" checks for the downstream contests the flush does not rewrite (the header covers the draws). */
const conditionChecks = (session: BracketSession, impact: Impact): ((tx: Transaction) => void) => {
  const checks: { key: ReturnType<typeof bracketKeys.matchState>; ver: number }[] = [];
  for (const contest of impact.contests) {
    const ms = session.byApiMatchId(contest.id);
    if (!ms || session.projectedVersion(ms.bracketMatchId) !== ms.ver) continue; // rewritten: its put is conditioned
    checks.push({ key: bracketKeys.matchState(session.tournamentId, session.scope, ms.bracketMatchId), ver: ms.ver });
  }
  return (tx) => {
    for (const c of checks) {
      tx.conditionCheck(c.key, { condition: '#ver = :read', names: { '#ver': 'ver' }, values: { ':read': c.ver } }, () =>
        errors.conflict('MATCH_CHANGED', 'A later match changed while the correction was saved; check and try again.'),
      );
    }
  };
};

/** People of each reset match hear it was withdrawn; people newly placed by the sync hear where they are now. */
const notices = async (
  ctx: RequestContext,
  tournamentId: string,
  session: BracketSession,
  withdrawn: readonly MatchStateRecord[],
  advancedIds: readonly string[],
  before: ReadonlyMap<string, MatchStateRecord>,
): Promise<(tx: Transaction) => void> => {
  const items: Item[] = [];
  for (const ms of withdrawn) {
    for (const userId of await usersOfRegistrations(ctx.deps.repos, tournamentId, [ms.participant1Id, ms.participant2Id])) {
      items.push(notificationItem(ctx, userId, { type: 'schedule_change', title: 'Match withdrawn', message: 'Your match was withdrawn after a result correction.', data: { tournamentId, matchId: ms.apiMatchId } }));
    }
  }
  for (const id of advancedIds) {
    const current = session.byApiMatchId(id);
    if (!current) continue;
    const was = before.get(id);
    const placed = [current.participant1Id, current.participant2Id].filter((r) => r && r !== was?.participant1Id && r !== was?.participant2Id);
    for (const userId of await usersOfRegistrations(ctx.deps.repos, tournamentId, placed)) {
      items.push(notificationItem(ctx, userId, { type: 'schedule_change', title: 'New match', message: `You are now in round ${current.round}, match ${current.matchNumber}.`, data: { tournamentId, matchId: id } }));
    }
  }
  return (tx) => {
    for (const item of items) tx.put(item);
  };
};

// ------------------------------------------------------------------ POST /corrections

export const correctMatchResult = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'ResultCorrectionRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const tournament = await loadTournament(ctx, tournamentId);
  const ref = await resolveMatchRef(ctx.deps.table, tournamentId, matchId);
  let redrawn: string[] = [];
  return withScopeRetry(async () => {
    for (;;) {
      const session = await BracketSession.loadForWrite(ctx.deps.table, tournamentId, ref.scope, now);
      session.assertReady(now);
      const ms = session.matchState(ref.bracketMatchId);
      if (!ms || ms.apiMatchId !== matchId) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
      if (!isPlayedFinal(ms)) throw errors.conflict('MATCH_NOT_COMPLETED', 'Only a played, final match can be corrected.');
      await assertResultRevision(ctx, tournamentId, ms);
      const p1 = ms.participant1Id as string;
      const p2 = ms.participant2Id as string;
      const category = await loadCategory(ctx, tournamentId, ms.categoryId);
      // Judged by the rules the match was played under (decision 10); a legacy match falls back to the settings.
      const rules = ms.scoringRules ?? scoringConfigFor(tournament, category, ms.stageId);
      const result = finalizeGameScores(request.scores, p1, p2, rules);
      if (result.error) throw errors.unprocessable(result.error.code, result.error.message);
      if (!result.winnerId) throw errors.unprocessable('MATCH_NOT_DECIDED', 'The corrected scores must decide the match.');
      // The winner follows the scores: the same scores would only append a revision that changes nothing.
      const sameScores = result.games.length === ms.scores.length && result.games.every((g, i) => g.score1 === ms.scores[i].score1 && g.score2 === ms.scores[i].score2);
      if (sameScores) throw errors.unprocessable('NO_CHANGE', 'The scores are the same as the current result. Change a game score to correct it.');
      const winnerChanged = result.winnerId !== ms.winnerId;
      const impact = await impactOf(ctx, session, category, ms, {
        winnerChanges: winnerChanged,
        newWinner: result.winnerId === p1 ? 'A' : 'B',
        ...(request.choice ? { choice: request.choice } : {}),
        ...(request.confirmedAffected ? { confirmedAffected: request.confirmedAffected } : {}),
      });
      if (impact.decision.redrawIds.length > 0) {
        // Decision 12: the draw goes first; if the correction then fails, the pool is simply unlocked and the
        // organizer saves again. The next pass sees no draw.
        await redraw(ctx, tournamentId, category, impact.draws);
        redrawn = impact.decision.redrawIds;
        continue;
      }

      const before = new Map(session.matchStates().map((m) => [m.apiMatchId, m]));
      const label = `R${ms.round} M${ms.matchNumber}`;
      const applied = winnerChanged ? await applyResets(ctx, session, impact, `Reset by correction of ${label}`, now) : NOTHING_APPLIED;
      const won = gamesWon(result.games, p1, p2);
      const record = session.store.records('match').find((m) => String(m.id) === ms.bracketMatchId);
      const stageType = record ? session.store.records('stage').find((s) => String(s.id) === String(record.stage_id))?.type : undefined;
      if (winnerChanged && record && stageType === 'round_robin') {
        // A round-robin result feeds no other match, and brackets-manager archives earlier rounds (locked for
        // update/reset), so the corrected result is written on the record itself. Standings are computed from it.
        const side = (opponent: unknown, score: number, outcome: 'win' | 'loss'): Record<string, unknown> => ({ ...(opponent as Record<string, unknown>), score, result: outcome });
        session.store.update('match', record.id, {
          ...record,
          opponent1: side(record.opponent1, won.score1, result.winnerId === p1 ? 'win' : 'loss'),
          opponent2: side(record.opponent2, won.score2, result.winnerId === p1 ? 'loss' : 'win'),
        });
      } else if (winnerChanged) {
        await resetBracketMatch(session, ms.bracketMatchId);
        try {
          await session.manager().update.match({
            id: session.bracketMatchRecordId(ms.bracketMatchId),
            opponent1: { score: won.score1, result: result.winnerId === p1 ? 'win' : 'loss' },
            opponent2: { score: won.score2, result: result.winnerId === p1 ? 'loss' : 'win' },
          });
        } catch (err) {
          throw new ApiError(409, 'BRACKET_LOCKED', { detail: `The bracket refused the corrected result: ${(err as Error).message}` });
        }
      } else if (record && (record.status as number) >= 4) {
        // Same winner (R-01): only the game counts change, and nothing downstream may move. brackets-manager's
        // update.match without `result` reads as "result removed" and pulls the winner out of the next match, so the
        // counts are written on the record itself, keeping its result and status (also when archived, status 5).
        const withScore = (opponent: unknown, score: number): unknown => (opponent && typeof opponent === 'object' ? { ...(opponent as Record<string, unknown>), score } : opponent);
        session.store.update('match', record.id, { ...record, opponent1: withScore(record.opponent1, won.score1), opponent2: withScore(record.opponent2, won.score2) });
      }

      const sides = await sidesOf(ctx, tournamentId, ms);
      const backfill = needsBackfill(ms) ? [backfillRevision(ms, sides, now)] : [];
      const revision = nextRevision(
        ctx,
        ms,
        {
          kind: 'official',
          expectedCurrent: backfill.length > 0 ? 1 : resultRevisionOf(ms),
          source: 'correction',
          sides,
          winnerId: result.winnerId,
          games: result.games,
          outcome: 'played',
          rules,
          reason: request.reason,
          ...(request.choice ? { choice: request.choice } : {}),
          affectedMatchIds: [...impact.decision.resetContestIds, ...impact.decision.voidContestIds, ...impact.decision.activateContestIds],
        },
        backfill.length > 0 ? backfilledChain(ms) : undefined,
      );
      const { walkoverReason: _w, earlyEnd: _e, ...kept } = ms;
      const corrected: MatchStateRecord = {
        ...kept,
        status: 'completed',
        scores: result.games,
        winnerId: result.winnerId,
        scoringRules: rules,
        resultRevision: revision.number,
        corrected: true,
        correctionCount: (ms.correctionCount ?? 0) + 1,
        updatedAt: now,
      };
      session.setMatchState(corrected);
      const sync = syncMatchStates(session, { now, ids: ctx.deps.ids });
      const releases = [...applied.releases];
      // A grand-final reset that is no longer needed (B-02), or a waiting match with new people, gives its court back.
      for (const r of sync.releasedCourts) if (!releases.some((x) => x.apiMatchId === r.apiMatchId)) releases.push(r);
      const release = await releaseHeld(ctx, tournamentId, session, releases);
      const checks = conditionChecks(session, impact);
      const notify = await notices(ctx, tournamentId, session, applied.withdrawn, sync.advancedMatchIds, before);
      const projected = { ...corrected, ver: session.projectedVersion(corrected.bracketMatchId) };
      const body: Schema<'ResultCorrectionResult'> = {
        match: matchToApi(projected, { scoringConfig: rules }),
        revision: revisionToApi(revision),
        resetMatchIds: impact.decision.resetContestIds,
        voidMatchIds: impact.decision.voidContestIds,
        activateMatchIds: impact.decision.activateContestIds,
        redrawIds: redrawn,
      };
      const response = json(200, body, { etag: etag(projected.ver) });
      const leagueHook = await sessionResultHook(ctx, tournamentId, category);
      await session.commit({
        now,
        opId: ctx.deps.ids.next(),
        decorate: (tx) => {
          release(tx);
          checks(tx);
          leagueHook(tx);
          for (const r of [...backfill, revision, ...applied.voids]) putRevision(tx, tournamentId, r);
          tx.put(
            commandAudit(ctx, tournamentId, {
              action: 'match.corrected',
              entityType: 'match',
              entityId: matchId,
              description: `Result corrected: ${request.reason}`,
              metadata: {
                before: { scores: ms.scores, winnerId: ms.winnerId, revision: resultRevisionOf(ms) },
                after: { scores: result.games, winnerId: result.winnerId, revision: revision.number },
                choice: request.choice ?? null,
                affectedMatchIds: revision.affectedMatchIds ?? [],
                redrawIds: redrawn,
              },
            }),
          );
          notify(tx);
          withIdempotency(ctx, response)(tx);
        },
      });
      return response;
    }
  });
};

// ------------------------------------------------------------------ POST /reset

export const resetMatch = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'MatchResetRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const releaseCourt = request.releaseCourt !== false;
  const revertBracket = request.revertBracket !== false;
  const ref = await resolveMatchRef(ctx.deps.table, tournamentId, matchId);
  return withScopeRetry(async () => {
    for (;;) {
      const session = await BracketSession.loadForWrite(ctx.deps.table, tournamentId, ref.scope, now);
      session.assertReady(now);
      const ms = session.matchState(ref.bracketMatchId);
      if (!ms || ms.apiMatchId !== matchId) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
      if (ms.bye) throw errors.conflict('MATCH_IS_BYE', 'A BYE cannot be reset.');
      const final = isPlayedFinal(ms);
      // A final match carries its result revision in If-Match (decision 5); a match not yet final keeps the version.
      if (final) await assertResultRevision(ctx, tournamentId, ms);
      else assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });

      let applied = NOTHING_APPLIED;
      let impact: Impact | null = null;
      let voidOwn: RevisionItem[] = [];
      // Spec 05 decision 8: withdrawing a league fixture's official result bumps its session counter too.
      let leagueHook: (tx: Transaction) => void = () => undefined;
      if (final) {
        const category = await loadCategory(ctx, tournamentId, ms.categoryId);
        leagueHook = await sessionResultHook(ctx, tournamentId, category);
        // A reset removes the winner: every holder downstream goes, and a grand-final reset is no longer needed
        // (the side that makes it needed did not win).
        impact = await impactOf(ctx, session, category, ms, {
          winnerChanges: revertBracket,
          newWinner: 'A',
          ...(request.choice ? { choice: request.choice } : {}),
          ...(request.confirmedAffected ? { confirmedAffected: request.confirmedAffected } : {}),
        });
        if (impact.decision.redrawIds.length > 0) {
          await redraw(ctx, tournamentId, category, impact.draws);
          continue;
        }
        if (revertBracket) {
          applied = await applyResets(ctx, session, impact, `Reset by reset of R${ms.round} M${ms.matchNumber}`, now);
          await resetBracketMatch(session, ms.bracketMatchId);
        }
        voidOwn = await voidRevisions(ctx, tournamentId, ms, request.reason, 'reset');
      }
      const cleared = clearedState(ms, now, !releaseCourt);
      const reset: MatchStateRecord = voidOwn.length > 0 ? { ...cleared, resultRevision: (voidOwn.at(-1) as RevisionItem).number } : cleared;
      session.setMatchState(reset);
      const sync = syncMatchStates(session, { now, ids: ctx.deps.ids });
      const releases = [...(releaseCourt ? [ms] : []), ...applied.releases];
      for (const r of sync.releasedCourts) if (!releases.some((x) => x.apiMatchId === r.apiMatchId)) releases.push(r);
      const release = await releaseHeld(ctx, tournamentId, session, releases);
      // After the sync and the release, so only the contests this flush leaves alone are checked.
      const checks = impact ? conditionChecks(session, impact) : (): void => undefined;
      const projected = { ...(session.matchState(reset.bracketMatchId) ?? reset), ver: session.projectedVersion(reset.bracketMatchId) };
      const response = json(200, matchToApi(projected), { etag: etag(projected.ver) });
      await session.commit({
        now,
        opId: ctx.deps.ids.next(),
        decorate: (tx) => {
          release(tx);
          checks(tx);
          leagueHook(tx);
          for (const r of [...voidOwn, ...applied.voids]) putRevision(tx, tournamentId, r);
          tx.put(
            commandAudit(ctx, tournamentId, {
              action: 'match.reset',
              entityType: 'match',
              entityId: matchId,
              description: `Match reset: ${request.reason}`,
              metadata: {
                before: { status: ms.status, scores: ms.scores, winnerId: ms.winnerId },
                releaseCourt,
                revertBracket,
                choice: request.choice ?? null,
                affectedMatchIds: applied.withdrawn.map((m) => m.apiMatchId),
              },
            }),
          );
          withIdempotency(ctx, response)(tx);
        },
      });
      return response;
    }
  });
};
