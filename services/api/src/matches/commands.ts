// Match commands (ADR-001 E6, DDB 5.1 and 5.3). Staff and volunteer scorekeepers use exactly these paths (ARCH-03);
// every scoring and completion rule comes from packages/domain, evaluated on the server.
import type { Schema } from '@courtmastr/api-types';
import {
  checkPoint,
  completeCurrentGame,
  currentGame,
  finalizeGameScores,
  formatScoreLine,
  gamesWon,
  hasPlayStarted,
  isGameCompletable,
  type EarlyEndOutcome,
  type GameScore,
  type GameScoreInput,
  type ScoringConfig,
} from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { bracketKeys } from '../data/bracket/scope';
import { keys } from '../data/keys';
import type { CategoryRecord, TournamentRecord } from '../data/repositories';
import { isConditionalCheckFailed } from '../data/table';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { BracketSession, withScopeRetry } from './bracket-session';
import { syncMatchStates } from './bracket-sync';
import { assertCourtAllowed, autoAssignAfterRelease, claimCourt, commitMatchWrites, putMatchState, releaseCourtItem } from './courts';
import { andNotBulkLeased, firstGame, fromMatchStateItem, isFinal, matchToApi, RECENT_EVENTS, refreshQueue, stampScoreEvent, type MatchStateRecord } from './match-state';
import { actorOf, activityItem, commandAudit, loadMatchState, resolveMatchRef, scoringConfigFor } from './support';
import { matchParticipantNames } from '../workspace/stats';

type MatchScoreResult = Schema<'MatchScoreResult'>;

export interface MatchTarget {
  readonly tournamentId: string;
  readonly matchId: string;
}

const PLAYABLE = ['ready', 'in_progress'] as const;

const scoreResponse = (ms: MatchStateRecord, config: ScoringConfig, flags: Omit<MatchScoreResult, 'match' | 'gameCompletable'> & { gameCompletable?: boolean }): ApiResponse => {
  const game = currentGame(ms.scores);
  const body: MatchScoreResult = {
    match: matchToApi(ms, { scoringConfig: config }),
    gameCompleted: flags.gameCompleted,
    gameCompletable: flags.gameCompletable ?? (game !== undefined && !isFinal(ms.status) ? isGameCompletable(game, config) : false),
    matchCompleted: flags.matchCompleted,
    ...(flags.advancedMatchIds ? { advancedMatchIds: flags.advancedMatchIds } : {}),
  };
  return json(200, body, { etag: etag(ms.ver) });
};

export const matchResponse = (ms: MatchStateRecord, config?: ScoringConfig): ApiResponse =>
  json(200, matchToApi(ms, { scoringConfig: config }), { etag: etag(ms.ver) });

interface ScoringContext {
  readonly tournament: TournamentRecord;
  readonly category: CategoryRecord | null;
}

const scoringContext = async (ctx: RequestContext, tournamentId: string, categoryId: string): Promise<ScoringContext> => {
  const [tournament, category] = await Promise.all([ctx.deps.repos.tournaments.get(tournamentId, { consistent: true }), ctx.deps.repos.categories.get(tournamentId, categoryId)]);
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  return { tournament, category };
};

const assertPlayable = (ms: MatchStateRecord): void => {
  if (isFinal(ms.status)) throw new ApiError(409, 'MATCH_FINAL', { detail: 'The match is already final; use a correction to change it.', extensions: { lastSeq: ms.lastSeq, status: ms.status } });
  if (!ms.participant1Id || !ms.participant2Id) throw errors.conflict('PARTICIPANT_MISSING', 'Both participants must be known.');
};

const versionCheck = (ctx: RequestContext, ms: MatchStateRecord): void => assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });

// ------------------------------------------------------------------ POST /points (DDB 5.3)

export const scorePoint = async (ctx: RequestContext, target: MatchTarget, eventId: string, request: Schema<'PointRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const { tournamentId, matchId } = target;
  const cache: { scoring?: ScoringContext } = {};
  for (let attempt = 0; ; attempt += 1) {
    // A match fenced by a live bulk bracket lease answers 409 BRACKET_BUSY (also on the re-read after a lost race).
    const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
    cache.scoring ??= await scoringContext(ctx, tournamentId, ms.categoryId);
    const scoring = cache.scoring;
    const config = scoringConfigFor(scoring.tournament, scoring.category, ms.stageId);
    if (request.seq <= ms.lastSeq) {
      // Duplicate replay of an applied event: 200 with the current state, no write (the outbox drops it).
      if (ms.recentEvents.includes(eventId)) return { ...scoreResponse(ms, config, { gameCompleted: false, matchCompleted: false }), headers: { etag: etag(ms.ver), 'idempotent-replayed': 'true' } };
      throw new ApiError(409, 'SEQ_CONFLICT', { detail: `Event ${request.seq} was already applied by another device; rebase on lastSeq ${ms.lastSeq}.`, extensions: { lastSeq: ms.lastSeq, match: matchToApi(ms) } });
    }
    if (isFinal(ms.status)) throw new ApiError(409, 'MATCH_FINAL', { detail: 'The match is final; the event is dropped.', extensions: { lastSeq: ms.lastSeq, status: ms.status } });
    if (!(PLAYABLE as readonly string[]).includes(ms.status)) throw errors.conflict('MATCH_NOT_STARTED', 'The match must be on a court (ready) or in progress to be scored.');
    if (request.seq !== ms.lastSeq + 1) {
      throw new ApiError(409, 'SEQ_CONFLICT', { detail: `Expected seq ${ms.lastSeq + 1}; events are applied strictly in order.`, extensions: { lastSeq: ms.lastSeq, match: matchToApi(ms) } });
    }
    versionCheck(ctx, ms);
    const game = currentGame(ms.scores);
    if (!game || game.gameNumber !== request.gameNumber) {
      throw new ApiError(409, 'GAME_MISMATCH', { detail: `The current game is ${game?.gameNumber ?? 'none'}.`, extensions: { currentGame: game?.gameNumber ?? null, lastSeq: ms.lastSeq } });
    }
    const check = checkPoint(game, request.side, request.delta as 1 | -1, config);
    if (!check.ok) throw errors.unprocessable(check.code, check.message);
    const index = ms.scores.indexOf(game);
    const field = request.side === 'participant1' ? 'score1' : 'score2';
    try {
      const condition = andNotBulkLeased(
        {
          condition: 'attribute_exists(PK) AND #ver = :expectedVer AND lastSeq = :previousSeq AND #status IN (:ready, :inProgress)',
          names: { '#side': field, '#status': 'status', '#ver': 'ver' },
          values: {
            ':delta': request.delta,
            ':seq': request.seq,
            ':events': [...ms.recentEvents, eventId].slice(-RECENT_EVENTS),
            ':inProgress': 'in_progress',
            ':ready': 'ready',
            ':now': now,
            ':by': actorOf(ctx).actorId,
            ':one': 1,
            ':expectedVer': ms.ver,
            ':previousSeq': ms.lastSeq,
          },
        },
        now,
      );
      const updated = await ctx.deps.table.update({
        Key: { ...bracketKeys.matchState(tournamentId, ms.scope, ms.bracketMatchId) },
        // Atomic increment of one side of one game (COR-05); a point never closes a game. Still one UpdateItem: the
        // bulk-lease fence is an attribute of this same item (DDB 4.2, 5.3).
        UpdateExpression: `SET scores[${index}].#side = scores[${index}].#side + :delta, lastSeq = :seq, recentEvents = :events, #status = :inProgress, startedAt = if_not_exists(startedAt, :now), scoringBy = :by, updatedAt = :now, #ver = #ver + :one`,
        ConditionExpression: condition.condition,
        ExpressionAttributeNames: condition.names,
        ExpressionAttributeValues: condition.values,
        ReturnValues: 'ALL_NEW',
      });
      const next = fromMatchStateItem(updated ?? {});
      return scoreResponse(next, config, { gameCompleted: false, matchCompleted: false });
    } catch (err) {
      // Lost a race with another device or command: re-read and classify (duplicate, conflict, final).
      if (isConditionalCheckFailed(err) && attempt < 3) continue;
      throw err;
    }
  }
};

// ------------------------------------------------------------------ completion (DDB 5.1)

interface Decision {
  readonly status: 'completed' | 'walkover';
  readonly winnerId: string;
  readonly scores: GameScore[];
  readonly walkoverReason?: string;
  readonly earlyEnd?: EarlyEndOutcome;
  readonly gameCompleted: boolean;
}

/**
 * One TransactWriteItems: idempotency record, MatchState, bracket result and advancement (next and loser-next
 * matches, their MatchStates joining the queue), court release, scope header, audit and activity (COR-03, COR-04).
 * The winner must be one of the two participants (SEC-03): there is no other way to advance anyone.
 */
const completeInScope = async (
  ctx: RequestContext,
  target: MatchTarget,
  decide: (ms: MatchStateRecord, config: ScoringConfig) => Decision,
  audit: { action: string; describe: (ms: MatchStateRecord, decision: Decision, labels: ResultLabels) => string },
): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const { tournamentId, matchId } = target;
  const ref = await resolveMatchRef(ctx.deps.table, tournamentId, matchId);
  const cache: { scoring?: ScoringContext; names?: Map<string, string> } = {};
  const outcome = await withScopeRetry(async () => {
    const session = await BracketSession.loadForWrite(ctx.deps.table, tournamentId, ref.scope, now);
    session.assertReady(now);
    const ms = session.matchState(ref.bracketMatchId);
    if (!ms || ms.apiMatchId !== matchId) throw errors.notFound('MATCH_NOT_FOUND', 'Match not found.');
    versionCheck(ctx, ms);
    assertPlayable(ms);
    cache.scoring ??= await scoringContext(ctx, tournamentId, ms.categoryId);
    const scoring = cache.scoring;
    // Activity and audit text name the event and the players, never registration ids (#296).
    cache.names ??= await matchParticipantNames(ctx, tournamentId, [ms]);
    const labels: ResultLabels = { categoryName: scoring.category?.name ?? null, names: cache.names };
    const config = scoringConfigFor(scoring.tournament, scoring.category, ms.stageId);
    const decision = decide(ms, config);
    const p1 = ms.participant1Id as string;
    const p2 = ms.participant2Id as string;
    if (decision.winnerId !== p1 && decision.winnerId !== p2) {
      throw errors.unprocessable('INVALID_WINNER', 'The winner must be one of the two participants of this match.');
    }

    const won = gamesWon(decision.scores, p1, p2);
    const p1Wins = decision.winnerId === p1;
    const bracketId = session.bracketMatchRecordId(ms.bracketMatchId);
    try {
      await session.manager().update.match(
        decision.status === 'walkover'
          ? { id: bracketId, ...(p1Wins ? { opponent2: { forfeit: true } } : { opponent1: { forfeit: true } }) }
          : {
              id: bracketId,
              opponent1: { score: won.score1, result: p1Wins ? 'win' : 'loss' },
              opponent2: { score: won.score2, result: p1Wins ? 'loss' : 'win' },
            },
      );
    } catch (err) {
      throw new ApiError(409, 'BRACKET_LOCKED', { detail: `The bracket refused the result: ${(err as Error).message}` });
    }
    const { courtId: _court, ...rest } = ms;
    const completed: MatchStateRecord = stampScoreEvent(ctx.scoreEvent, ms, refreshQueue(
      {
        ...rest,
        status: decision.status,
        winnerId: decision.winnerId,
        scores: decision.scores,
        completedAt: now,
        updatedAt: now,
        ...(decision.walkoverReason ? { walkoverReason: decision.walkoverReason } : {}),
        ...(decision.earlyEnd ? { earlyEnd: decision.earlyEnd } : {}),
      },
      now,
    ));
    session.setMatchState(completed);
    const sync = syncMatchStates(session, { now, ids: ctx.deps.ids });
    const projected = { ...completed, ver: session.projectedVersion(completed.bracketMatchId) };
    const response = scoreResponse(projected, config, {
      gameCompleted: decision.gameCompleted,
      gameCompletable: false,
      matchCompleted: true,
      advancedMatchIds: sync.advancedMatchIds,
    });
    await session.commit({
      now,
      opId: ctx.deps.ids.next(),
      decorate: (tx) => {
        if (ms.courtId) {
          tx.update(keys.court(tournamentId, ms.courtId), 'SET #status = :available, updatedAt = :now REMOVE currentMatch ADD ver :one', {
            condition: 'currentMatch.matchId = :m',
            names: { '#status': 'status' },
            values: { ':available': 'available', ':now': now, ':one': 1, ':m': matchId },
          });
        }
        for (const r of sync.releasedCourts) releaseCourtItem(tx, tournamentId, r.courtId as string, r.apiMatchId, now);
        tx.put(
          commandAudit(ctx, tournamentId, {
            action: audit.action,
            entityType: 'match',
            entityId: matchId,
            description: audit.describe(ms, decision, labels),
            metadata: { winnerId: decision.winnerId, scores: decision.scores, advancedMatchIds: sync.advancedMatchIds },
          }),
        );
        tx.put(activityItem(ctx, tournamentId, decision.earlyEnd === 'retired' ? 'match_retired' : decision.status === 'walkover' ? 'match_walkover' : 'match_completed', audit.describe(ms, decision, labels), matchId));
        withIdempotency(ctx, response)(tx);
      },
    });
    return { response, releasedCourtId: ms.courtId };
  });
  if (outcome.releasedCourtId && cache.scoring) {
    await autoAssignAfterRelease(ctx, cache.scoring.tournament, outcome.releasedCourtId);
  }
  return outcome.response;
};

interface ResultLabels {
  readonly categoryName: string | null;
  /** registrationId -> display name (team name, else the players' names). */
  readonly names: ReadonlyMap<string, string>;
}

/** "Men's Singles R1 M3": the event and the match, never an id. */
const matchLabel = (ms: MatchStateRecord, labels: ResultLabels): string =>
  `${labels.categoryName ? `${labels.categoryName} ` : 'Match '}R${ms.round} M${ms.matchNumber}`;

const nameOf = (labels: ResultLabels, registrationId: string | null | undefined): string =>
  (registrationId ? labels.names.get(registrationId) : undefined) ?? 'TBD';

/** "Men's Singles R1 M3 finished. Liam Novak beat Anders Lee 15-21, 21-14, 21-18." (scores from the winner's side). */
const describeResult = (ms: MatchStateRecord, decision: Decision, labels: ResultLabels): string => {
  const winnerIsP1 = decision.winnerId === ms.participant1Id;
  const loserId = winnerIsP1 ? ms.participant2Id : ms.participant1Id;
  if (decision.status === 'walkover') return describeWalkover(ms, decision, labels);
  const games = decision.scores
    .filter((g) => g.score1 > 0 || g.score2 > 0)
    .map((g) => (winnerIsP1 ? `${g.score1}-${g.score2}` : `${g.score2}-${g.score1}`))
    .join(', ');
  return `${matchLabel(ms, labels)} finished. ${nameOf(labels, decision.winnerId)} beat ${nameOf(labels, loserId)}${games ? ` ${games}` : ''}.`;
};

const describeWalkover = (ms: MatchStateRecord, decision: Decision, labels: ResultLabels): string => {
  const loserId = decision.winnerId === ms.participant1Id ? ms.participant2Id : ms.participant1Id;
  const reason = decision.walkoverReason ? ` (${decision.walkoverReason})` : '';
  if (decision.earlyEnd === 'retired') {
    return `${matchLabel(ms, labels)} ended by retirement${reason} at ${formatScoreLine(decision.scores)}. ${nameOf(labels, decision.winnerId)} beat ${nameOf(labels, loserId)}.`;
  }
  return `${matchLabel(ms, labels)} walkover${reason}. ${nameOf(labels, decision.winnerId)} advances over ${nameOf(labels, loserId)}.`;
};

const finalized = (inputs: readonly GameScoreInput[], ms: MatchStateRecord, config: ScoringConfig, allowTrailingIncomplete: boolean): { games: GameScore[]; winnerId?: string } => {
  const out = finalizeGameScores(inputs, ms.participant1Id as string, ms.participant2Id as string, config, { allowTrailingIncomplete });
  if (out.error) throw errors.unprocessable(out.error.code, out.error.message);
  return out;
};

// ------------------------------------------------------------------ POST /games/complete

export const completeGame = async (ctx: RequestContext, target: MatchTarget, request: Schema<'GameCompleteRequest'>): Promise<ApiResponse> => {
  const ms = await loadMatchState(ctx.deps.table, target.tournamentId, target.matchId, ctx.now.toISOString());
  versionCheck(ctx, ms);
  assertPlayable(ms);
  if (!(PLAYABLE as readonly string[]).includes(ms.status)) throw errors.conflict('MATCH_NOT_STARTED', 'The match has not started.');
  const game = currentGame(ms.scores);
  if (!game || game.gameNumber !== request.gameNumber) {
    throw new ApiError(409, 'GAME_MISMATCH', { detail: `The current game is ${game?.gameNumber ?? 'none'}.`, extensions: { currentGame: game?.gameNumber ?? null } });
  }
  const scoring = await scoringContext(ctx, target.tournamentId, ms.categoryId);
  const config = scoringConfigFor(scoring.tournament, scoring.category, ms.stageId);
  const closed = completeCurrentGame(ms.scores, ms.participant1Id as string, ms.participant2Id as string, config);
  if (!closed) throw errors.unprocessable('GAME_NOT_COMPLETE', `Game ${game.gameNumber} at ${game.score1}-${game.score2} is not a valid final score.`);

  if (closed.matchWinnerId) {
    // The deciding game: complete, advance and release in one transaction (re-validated inside the unit of work).
    return completeInScope(
      ctx,
      target,
      (current, cfg) => {
        const again = completeCurrentGame(current.scores, current.participant1Id as string, current.participant2Id as string, cfg);
        if (!again?.matchWinnerId) throw errors.conflict('MATCH_CHANGED', 'The match changed concurrently; reload and retry.');
        return { status: 'completed', winnerId: again.matchWinnerId, scores: again.games, gameCompleted: true };
      },
      { action: 'match.completed', describe: describeResult },
    );
  }
  const now = ctx.now.toISOString();
  const nextGames = closed.games.length < config.gamesPerMatch ? [...closed.games, { ...firstGame(), gameNumber: closed.games.length + 1 }] : closed.games;
  const tx = transaction(ctx.deps.table);
  const written = putMatchState(tx, ms, { ...ms, scores: nextGames, status: 'in_progress', startedAt: ms.startedAt ?? now, updatedAt: now }, ctx);
  const response = scoreResponse(written, config, { gameCompleted: true, gameCompletable: false, matchCompleted: false });
  tx.put(commandAudit(ctx, target.tournamentId, { action: 'match.game_completed', entityType: 'match', entityId: target.matchId, description: `Game ${game.gameNumber} completed (${game.score1}-${game.score2}).` }));
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};

// ------------------------------------------------------------------ POST /complete

export const completeMatch = async (ctx: RequestContext, target: MatchTarget, request: Schema<'CompleteMatchRequest'>): Promise<ApiResponse> => {
  // A shared-PIN scorer scores rally by rally (PD-7): ending the match from the live score is fine, sending a score
  // sheet is manual entry, which stays with account scorekeepers and organizers.
  if (ctx.principal.kind === 'volunteer' && request.scores && request.scores.length > 0) {
    throw errors.forbidden('PIN_RALLY_ONLY', 'A shared PIN can score rally by rally only. Ask the organizer to enter or fix a result.');
  }
  return completeInScope(
    ctx,
    target,
    (ms, config) => {
      let games: GameScore[];
      let winnerId: string | undefined;
      if (request.scores && request.scores.length > 0) {
        ({ games, winnerId } = finalized(request.scores, ms, config, false));
      } else {
        // The live scores: completed games plus a final-valued current game; a 0-0 trailing game is dropped.
        const live = ms.scores.filter((g) => g.isComplete || g.score1 > 0 || g.score2 > 0);
        ({ games, winnerId } = finalized(live, ms, config, false));
      }
      if (!winnerId) throw errors.unprocessable('MATCH_NOT_DECIDED', 'The scores do not decide the match.');
      if (request.winnerId && request.winnerId !== winnerId) {
        if (request.winnerId !== ms.participant1Id && request.winnerId !== ms.participant2Id) {
          throw errors.unprocessable('INVALID_WINNER', 'The winner must be one of the two participants of this match.');
        }
        throw errors.unprocessable('WINNER_MISMATCH', 'winnerId does not match the winner computed from the scores.');
      }
      return { status: 'completed', winnerId, scores: games, gameCompleted: false };
    },
    { action: 'match.completed', describe: describeResult },
  );
};

// ------------------------------------------------------------------ POST /walkover

export const recordWalkover = async (ctx: RequestContext, target: MatchTarget, request: Schema<'WalkoverRequest'>): Promise<ApiResponse> =>
  completeInScope(
    ctx,
    target,
    (ms) => {
      const outcome: EarlyEndOutcome = request.outcome ?? 'walkover';
      // Every game with play is kept, including the game in play (#281): a retirement shows "21-18, 11-9 ret.".
      const played = ms.scores.filter((g) => g.isComplete || g.score1 > 0 || g.score2 > 0);
      if (outcome === 'retired' && !hasPlayStarted(played)) {
        throw errors.unprocessable('RETIREMENT_BEFORE_PLAY', 'No point has been scored yet, so this is a walkover, not a retirement.');
      }
      return { status: 'walkover', winnerId: request.winnerId, scores: played, walkoverReason: request.reason, earlyEnd: outcome, gameCompleted: false };
    },
    { action: 'match.walkover', describe: describeWalkover },
  );

// ------------------------------------------------------------------ PUT /scores

export const replaceMatchScores = async (ctx: RequestContext, target: MatchTarget, request: Schema<'ScoresReplaceRequest'>): Promise<ApiResponse> => {
  const ms = await loadMatchState(ctx.deps.table, target.tournamentId, target.matchId, ctx.now.toISOString());
  versionCheck(ctx, ms);
  assertPlayable(ms);
  const scoring = await scoringContext(ctx, target.tournamentId, ms.categoryId);
  const config = scoringConfigFor(scoring.tournament, scoring.category, ms.stageId);
  const result = finalized(request.scores, ms, config, true);
  if (request.complete && result.winnerId) {
    return completeInScope(
      ctx,
      target,
      (current, cfg) => {
        const again = finalized(request.scores, current, cfg, false);
        if (!again.winnerId) throw errors.unprocessable('MATCH_NOT_DECIDED', 'The scores do not decide the match.');
        return { status: 'completed', winnerId: again.winnerId, scores: again.games, gameCompleted: false };
      },
      { action: 'match.completed', describe: describeResult },
    );
  }
  const now = ctx.now.toISOString();
  let games = result.games;
  if (!result.winnerId && games.every((g) => g.isComplete) && games.length < config.gamesPerMatch) games = [...games, { ...firstGame(), gameNumber: games.length + 1 }];
  const tx = transaction(ctx.deps.table);
  const written = putMatchState(tx, ms, refreshQueue({ ...ms, scores: games, status: ms.status === 'scheduled' ? 'scheduled' : 'in_progress', updatedAt: now }, now), ctx);
  const response = scoreResponse(written, config, { gameCompleted: false, matchCompleted: false });
  tx.put(commandAudit(ctx, target.tournamentId, { action: 'match.scores_replaced', entityType: 'match', entityId: target.matchId, description: 'Scores replaced.', metadata: { scores: games } }));
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};

// ------------------------------------------------------------------ POST /start

export const startMatch = async (ctx: RequestContext, target: MatchTarget, request: Schema<'StartMatchRequest'>): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, target.tournamentId, target.matchId, now);
  versionCheck(ctx, ms);
  assertPlayable(ms);
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_ALREADY_STARTED', 'The match is already in progress.');
  if (request.courtId && ms.courtId && request.courtId !== ms.courtId) throw errors.conflict('COURT_MISMATCH', 'The match is assigned to another court.');
  const tx = transaction(ctx.deps.table);
  let courtId = ms.courtId;
  if (request.courtId && !ms.courtId) {
    const court = await ctx.deps.repos.courts.get(target.tournamentId, request.courtId);
    if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
    // Same gate as assignment; there is no force here, so an organizer overrides by assigning with force first.
    await assertCourtAllowed(ctx, target.tournamentId, ms, court, false);
    claimCourt(tx, target.tournamentId, request.courtId, ms, now);
    courtId = request.courtId;
  }
  const { queuedAt: _queued, ...rest } = ms;
  const written = putMatchState(
    tx,
    ms,
    { ...rest, ...(courtId ? { courtId } : {}), status: 'in_progress', startedAt: ms.startedAt ?? now, scoringBy: actorOf(ctx).actorId, scores: ms.scores.length > 0 ? ms.scores : [firstGame()], updatedAt: now },
    ctx,
  );
  const response = matchResponse(written);
  tx.put(commandAudit(ctx, target.tournamentId, { action: 'match.started', entityType: 'match', entityId: target.matchId, description: `Match ${ms.round}.${ms.matchNumber} started.` }));
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};
