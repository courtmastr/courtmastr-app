// POST /tournaments/{t}/score-events: replays an offline scorekeeper outbox (ADR-001 E6, COR-02). Events are grouped
// by match and applied in per-match `sequence` order through the same commands as the online routes (one code path,
// ARCH-03), each authorized as that command and each consuming exactly lastSeq + 1 in the command's own MatchState
// write. Every event gets a result:
//   applied    the command committed
//   duplicate  the event id is already in the match's recent events (an earlier replay applied it)
//   stale      sequence <= lastSeq: another device already used that sequence number
//   rejected   with a code: SEQ_GAP (an earlier sequence has not arrived yet; resend after it), MATCH_FINAL,
//              FORBIDDEN, INVALID_EVENT, or the command's own error code
// The batch's Idempotency-Key replays the whole result; per-event dedup does not depend on it.
import { OPERATIONS, type OperationId } from '@courtmastr/api-schema';
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { ApiError } from '../http/problem';
import { json } from '../handler-support';
import type { ApiResponse } from '../http/types';
import { AuthzContext, authorize } from '../middleware/authorize';
import { completeGame, completeMatch, recordWalkover, replaceMatchScores, scorePoint, startMatch, type MatchTarget } from './commands';
import type { MatchStateRecord } from './match-state';
import { loadMatchState } from './support';

type ScoreEvent = Schema<'ScoreEvent'>;
type ScoreEventResult = Schema<'ScoreEventResult'>;

const COMMAND_OF: Record<ScoreEvent['type'], OperationId> = {
  start: 'startMatch',
  point: 'scorePoint',
  undo: 'scorePoint',
  set_scores: 'replaceMatchScores',
  complete_game: 'completeGame',
  complete: 'completeMatch',
  walkover: 'recordWalkover',
};

class InvalidEvent extends Error {}

/** The command call of one event, after its payload was checked against the event type. */
const commandOf = (event: ScoreEvent): ((ctx: RequestContext, target: MatchTarget) => Promise<ApiResponse>) => {
  switch (event.type) {
    case 'point':
    case 'undo': {
      if (!event.point) throw new InvalidEvent('A point event needs `point`.');
      if (event.point.seq !== event.sequence) throw new InvalidEvent('point.seq must equal the event sequence.');
      if ((event.type === 'undo') !== (event.point.delta === -1)) throw new InvalidEvent('A point has delta 1 and an undo has delta -1.');
      const point = event.point;
      return (ctx, target) => scorePoint(ctx, target, event.eventId, point);
    }
    case 'start':
      return (ctx, target) => startMatch(ctx, target, { force: false });
    case 'set_scores': {
      if (!event.scores || event.scores.length === 0) throw new InvalidEvent('A set_scores event needs `scores`.');
      const scores = event.scores;
      return (ctx, target) => replaceMatchScores(ctx, target, { scores, complete: false });
    }
    case 'complete_game': {
      if (!event.game) throw new InvalidEvent('A complete_game event needs `game`.');
      const game = event.game;
      return (ctx, target) => completeGame(ctx, target, game);
    }
    case 'complete': {
      const scores = event.scores;
      return (ctx, target) => completeMatch(ctx, target, scores && scores.length > 0 ? { scores } : {});
    }
    case 'walkover': {
      if (!event.walkover) throw new InvalidEvent('A walkover event needs `walkover`.');
      const walkover = event.walkover;
      return (ctx, target) => recordWalkover(ctx, target, walkover);
    }
  }
};

/** Duplicate / stale / gap, from the match as it is now; null when the event is next in line. */
const classify = (event: ScoreEvent, ms: MatchStateRecord): ScoreEventResult | null => {
  const base = { eventId: event.eventId, matchVersion: ms.ver };
  if (ms.recentEvents.includes(event.eventId)) return { ...base, status: 'duplicate' };
  if (event.sequence <= ms.lastSeq) return { ...base, status: 'stale', code: 'SEQ_CONFLICT' };
  if (event.sequence > ms.lastSeq + 1) return { ...base, status: 'rejected', code: 'SEQ_GAP' };
  return null;
};

export const submitScoreEvents = async (ctx: RequestContext, tournamentId: string, batch: Schema<'ScoreEventBatch'>): Promise<ApiResponse> => {
  const results = new Map<string, ScoreEventResult>();
  const authorized = new Map<OperationId, Promise<AuthzContext | null>>();
  const authzFor = (op: OperationId): Promise<AuthzContext | null> => {
    let promise = authorized.get(op);
    if (!promise) {
      const az = new AuthzContext(ctx.principal, ctx.authz.resource, ctx.deps, ctx.request, OPERATIONS[op].authz.resource);
      promise = authorize(OPERATIONS[op], az).then(
        () => az,
        (err: unknown) => {
          if (err instanceof ApiError && err.status === 403) return null;
          throw err;
        },
      );
      authorized.set(op, promise);
    }
    return promise;
  };

  // A repeated event id inside one batch is applied once.
  const seen = new Set<string>();
  const byMatch = new Map<string, ScoreEvent[]>();
  for (const event of batch.events) {
    if (seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    byMatch.set(event.matchId, [...(byMatch.get(event.matchId) ?? []), event]);
  }

  for (const [matchId, events] of byMatch) {
    const target: MatchTarget = { tournamentId, matchId };
    let ms: MatchStateRecord;
    try {
      ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, ctx.now.toISOString());
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      for (const e of events) results.set(e.eventId, { eventId: e.eventId, status: 'rejected', code: err.code });
      continue;
    }
    for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
      const op = COMMAND_OF[event.type];
      const earlier = classify(event, ms);
      if (earlier) {
        results.set(event.eventId, earlier);
        continue;
      }
      let run: (c: RequestContext, t: MatchTarget) => Promise<ApiResponse>;
      try {
        run = commandOf(event);
      } catch (err) {
        if (!(err instanceof InvalidEvent)) throw err;
        results.set(event.eventId, { eventId: event.eventId, status: 'rejected', code: 'INVALID_EVENT', matchVersion: ms.ver });
        continue;
      }
      const az = await authzFor(op);
      if (!az) {
        results.set(event.eventId, { eventId: event.eventId, status: 'rejected', code: 'FORBIDDEN', matchVersion: ms.ver });
        continue;
      }
      const sub: RequestContext = {
        ...ctx,
        operationId: op,
        operation: OPERATIONS[op],
        authz: az,
        ifMatch: null,
        idempotency: null,
        // scorePoint consumes the sequence itself (its seq is the event sequence); the other commands get the stamp.
        scoreEvent: op === 'scorePoint' ? null : { eventId: event.eventId, sequence: event.sequence },
      };
      try {
        const response = await run(sub, target);
        ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, ctx.now.toISOString());
        const replayed = response.headers?.['idempotent-replayed'] === 'true';
        results.set(event.eventId, { eventId: event.eventId, status: replayed ? 'duplicate' : 'applied', matchVersion: ms.ver });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, ctx.now.toISOString()).catch(() => ms);
        // A lost race on the sequence is classified against the match as it is now.
        const after = err.code === 'SEQ_CONFLICT' ? classify(event, ms) : null;
        results.set(event.eventId, after ?? { eventId: event.eventId, status: 'rejected', code: err.code, matchVersion: ms.ver });
      }
    }
  }

  const body: Schema<'ScoreEventBatchResult'> = {
    results: batch.events.map((e) => results.get(e.eventId) ?? { eventId: e.eventId, status: 'duplicate' }),
  };
  return json(200, body);
};
