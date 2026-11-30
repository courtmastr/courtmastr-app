// Score corrections and match resets (DDB 5.1, COR-01, COR-08, COR-09). Only this match's own downstream subtree,
// found through bracket links, is touched; started downstream matches block unless the caller cascades.
import type { Schema } from '@courtmastr/api-types';
import { finalizeGameScores, gamesWon } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { Table } from '../data/table';
import { withIdempotency, json } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { BracketSession, withScopeRetry } from './bracket-session';
import { syncMatchStates } from './bracket-sync';
import { holdsFloor, releaseHeld } from './floor';
import { firstGame, isFinal, matchToApi, refreshQueue, type MatchStateRecord } from './match-state';
import { actorOf, commandAudit, loadCategory, loadTournament, resolveMatchRef, scoringConfigFor } from './support';

type ScoreCorrection = Schema<'ScoreCorrection'>;

/** Downstream bracket matches fed by `bracketMatchId` (winner and loser paths), each before the matches it feeds. */
const downstreamOf = async (session: BracketSession, bracketMatchId: string): Promise<string[]> => {
  // Round-robin matches feed nothing: brackets-manager's nextMatches would return the next round of the group, which
  // is exactly the "every match of the participant" reversal of COR-01. Only elimination stages have bracket links.
  const record = session.store.records('match').find((m) => String(m.id) === bracketMatchId);
  const stage = record ? session.store.records('stage').find((s) => String(s.id) === String(record.stage_id)) : undefined;
  if (!stage || (stage.type !== 'single_elimination' && stage.type !== 'double_elimination')) return [];
  const manager = session.manager();
  const links = new Map<string, string[]>();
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
  return postOrder.reverse().filter((id) => id !== bracketMatchId);
};

const hasStarted = (ms: MatchStateRecord): boolean => ms.status === 'in_progress' || (isFinal(ms.status) && ms.bye !== true);

/** Back to "not played": scores cleared, court released, queue rejoined. lastSeq is kept so late events stay stale. */
const clearedState = (ms: MatchStateRecord, now: string, keepCourt: boolean): MatchStateRecord => {
  const { completedAt: _c, startedAt: _s, walkoverReason: _w, earlyEnd: _e, courtId, ...rest } = ms;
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

export const correctMatchScore = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'ScoreCorrectionRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const tournament = await loadTournament(ctx, tournamentId);
  const ref = await resolveMatchRef(ctx.deps.table, tournamentId, matchId);
  return withScopeRetry(async () => {
    const session = await BracketSession.loadForWrite(ctx.deps.table, tournamentId, ref.scope, now);
    session.assertReady(now);
    const ms = session.matchState(ref.bracketMatchId);
    if (!ms || ms.apiMatchId !== matchId) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    if ((ms.status !== 'completed' && ms.status !== 'walkover') || ms.bye) throw errors.conflict('MATCH_NOT_COMPLETED', 'Only a played, final match can be corrected.');
    const p1 = ms.participant1Id as string;
    const p2 = ms.participant2Id as string;
    const category = await loadCategory(ctx, tournamentId, ms.categoryId);
    const config = scoringConfigFor(tournament, category, ms.stageId);
    const result = finalizeGameScores(request.scores, p1, p2, config);
    if (result.error) throw errors.unprocessable(result.error.code, result.error.message);
    if (!result.winnerId) throw errors.unprocessable('MATCH_NOT_DECIDED', 'The corrected scores must decide the match.');
    const winnerChanged = result.winnerId !== ms.winnerId;
    if (winnerChanged && ms.levelId === null && category.poolStageId === ms.stageId && category.eliminationStageId) {
      throw errors.conflict('POOL_LOCKED', 'The elimination stage was generated from these pool results; delete it before changing a pool winner.');
    }

    const affected: string[] = [];
    const releases: MatchStateRecord[] = [];
    const won = gamesWon(result.games, p1, p2);
    const manager = session.manager();
    const record = session.store.records('match').find((m) => String(m.id) === ms.bracketMatchId);
    const stageType = record ? session.store.records('stage').find((s) => String(s.id) === String(record.stage_id))?.type : undefined;
    if (winnerChanged && record && stageType === 'round_robin') {
      // A round-robin result feeds no other match, and brackets-manager archives earlier rounds (locked for
      // update/reset), so the corrected result is written on the record itself. Standings are computed from it.
      const side = (opponent: unknown, score: number, result: 'win' | 'loss'): Record<string, unknown> => ({ ...(opponent as Record<string, unknown>), score, result });
      session.store.update('match', record.id, {
        ...record,
        opponent1: side(record.opponent1, won.score1, result.winnerId === p1 ? 'win' : 'loss'),
        opponent2: side(record.opponent2, won.score2, result.winnerId === p1 ? 'loss' : 'win'),
      });
    } else if (winnerChanged) {
      const downstream = await downstreamOf(session, ms.bracketMatchId);
      const states = downstream.map((id) => session.matchState(id)).filter((d): d is MatchStateRecord => Boolean(d));
      const started = states.filter(hasStarted);
      if (started.length > 0 && !request.cascade) {
        throw new ApiError(409, 'DOWNSTREAM_STARTED', {
          detail: 'Downstream matches already started; pass cascade=true to reset them.',
          extensions: { matchIds: started.map((d) => d.apiMatchId) },
        });
      }
      // Leaves first, so brackets-manager never sees a locked next match.
      for (const id of [...downstream].reverse()) {
        const state = session.matchState(id);
        if (!state || !hasStarted(state)) continue;
        await resetBracketMatch(session, id);
        if (holdsFloor(state)) releases.push(state);
        session.setMatchState(clearedState(state, now, false));
        affected.push(state.apiMatchId);
      }
      await resetBracketMatch(session, ms.bracketMatchId);
      try {
        await manager.update.match({
          id: session.bracketMatchRecordId(ms.bracketMatchId),
          opponent1: { score: won.score1, result: result.winnerId === p1 ? 'win' : 'loss' },
          opponent2: { score: won.score2, result: result.winnerId === p1 ? 'loss' : 'win' },
        });
      } catch (err) {
        throw new ApiError(409, 'BRACKET_LOCKED', { detail: `The bracket refused the corrected result: ${(err as Error).message}` });
      }
    } else {
      // Same winner (R-01): only the game counts change, and nothing downstream may move. brackets-manager's
      // update.match without `result` reads as "result removed" and pulls the winner out of the next match, so the
      // counts are written on the record itself, keeping its result and status (also when archived, status 5).
      if (record && (record.status as number) >= 4) {
        const withScore = (opponent: unknown, score: number): unknown => (opponent && typeof opponent === 'object' ? { ...(opponent as Record<string, unknown>), score } : opponent);
        session.store.update('match', record.id, { ...record, opponent1: withScore(record.opponent1, won.score1), opponent2: withScore(record.opponent2, won.score2) });
      }
    }

    const corrected: MatchStateRecord = {
      ...ms,
      status: 'completed',
      scores: result.games,
      winnerId: result.winnerId,
      corrected: true,
      correctionCount: (ms.correctionCount ?? 0) + 1,
      updatedAt: now,
    };
    session.setMatchState(corrected);
    const sync = syncMatchStates(session, { now, ids: ctx.deps.ids });
    for (const id of sync.advancedMatchIds) if (!affected.includes(id)) affected.push(id);
    // A grand-final reset that is no longer needed (B-02) gives its court back.
    for (const r of sync.releasedCourts) {
      if (!releases.some((x) => x.apiMatchId === r.apiMatchId)) releases.push(r);
      if (!affected.includes(r.apiMatchId)) affected.push(r.apiMatchId);
    }

    const correction: ScoreCorrection = {
      id: ctx.deps.ids.next(),
      matchId,
      before: { scores: ms.scores, winnerId: ms.winnerId },
      after: { scores: result.games, winnerId: result.winnerId },
      reason: request.reason,
      correctedBy: actorOf(ctx).actorId,
      correctedAt: now,
      affectedMatchIds: affected,
    };
    const release = await releaseHeld(ctx, tournamentId, session, releases);
    const projected = { ...corrected, ver: session.projectedVersion(corrected.bracketMatchId) };
    const response = json(200, { match: matchToApi(projected, { scoringConfig: config }), correction }, { etag: etag(projected.ver) });
    await session.commit({
      now,
      opId: ctx.deps.ids.next(),
      decorate: (tx) => {
        release(tx);
        tx.put({ ...keys.correction(tournamentId, ms.scope, matchId, now, correction.id), type: 'Correction', tournamentId, ...correction });
        tx.put(
          commandAudit(ctx, tournamentId, {
            action: 'match.corrected',
            entityType: 'match',
            entityId: matchId,
            description: `Score corrected: ${request.reason}`,
            metadata: { before: correction.before, after: correction.after, affectedMatchIds: affected, cascade: request.cascade === true },
          }),
        );
        withIdempotency(ctx, response)(tx);
      },
    });
    return response;
  });
};

export const resetMatch = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'MatchResetRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const releaseCourt = request.releaseCourt !== false;
  const revertBracket = request.revertBracket !== false;
  const ref = await resolveMatchRef(ctx.deps.table, tournamentId, matchId);
  return withScopeRetry(async () => {
    const session = await BracketSession.loadForWrite(ctx.deps.table, tournamentId, ref.scope, now);
    session.assertReady(now);
    const ms = session.matchState(ref.bracketMatchId);
    if (!ms || ms.apiMatchId !== matchId) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    if (ms.bye) throw errors.conflict('MATCH_IS_BYE', 'A BYE cannot be reset.');
    if (isFinal(ms.status) && revertBracket) {
      const downstream = await downstreamOf(session, ms.bracketMatchId);
      const started = downstream.map((id) => session.matchState(id)).filter((d): d is MatchStateRecord => Boolean(d) && hasStarted(d as MatchStateRecord));
      if (started.length > 0) {
        throw new ApiError(409, 'DOWNSTREAM_STARTED', { detail: 'Downstream matches already started; reset them first.', extensions: { matchIds: started.map((d) => d.apiMatchId) } });
      }
      await resetBracketMatch(session, ms.bracketMatchId);
    }
    const reset = clearedState(ms, now, !releaseCourt);
    session.setMatchState(reset);
    const sync = syncMatchStates(session, { now, ids: ctx.deps.ids });
    const release = await releaseHeld(ctx, tournamentId, session, [...(releaseCourt ? [ms] : []), ...sync.releasedCourts]);
    const projected = { ...(session.matchState(reset.bracketMatchId) ?? reset), ver: session.projectedVersion(reset.bracketMatchId) };
    const response = json(200, matchToApi(projected), { etag: etag(projected.ver) });
    await session.commit({
      now,
      opId: ctx.deps.ids.next(),
      decorate: (tx) => {
        release(tx);
        tx.put(
          commandAudit(ctx, tournamentId, {
            action: 'match.reset',
            entityType: 'match',
            entityId: matchId,
            description: `Match reset: ${request.reason}`,
            metadata: { before: { status: ms.status, scores: ms.scores, winnerId: ms.winnerId }, releaseCourt, revertBracket },
          }),
        );
        withIdempotency(ctx, response)(tx);
      },
    });
    return response;
  });
};

/** GET /matches/{m}/corrections (organizer-only, SEC-15). */
export const listCorrections = async (table: Table, tournamentId: string, scope: string, matchId: string): Promise<ScoreCorrection[]> => {
  const items = await table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentLogPartition(tournamentId), ':prefix': keys.correctionPrefix(scope, matchId) },
    ConsistentRead: true,
  });
  return items.map((item) => ({
    id: item.id as string,
    matchId: item.matchId as string,
    before: item.before as ScoreCorrection['before'],
    after: item.after as ScoreCorrection['after'],
    reason: item.reason as string,
    correctedBy: item.correctedBy as string,
    correctedAt: item.correctedAt as string,
    affectedMatchIds: (item.affectedMatchIds as string[] | undefined) ?? [],
  }));
};
