// Call to Court (competition core, slice 2a): call a waiting match to a court as next up (the court's on-deck match),
// undo or replace the call, and the staff court board. A call claims the people of the match like an assignment, so
// nobody is called to two courts or called while playing; the domain floor rules decide (matches/floor.ts). The call
// notifies every user linked to the players (it replaces the old announce endpoint).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import { TTL_ATTRIBUTE } from '../data/table-schema';
import { transaction, type Transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { notificationItem, usersOfRegistrations } from '../workspace/notifications';
import { commitMatchWrites, courtToApi, overrideOf, putMatchState } from './courts';
import { ensureFloorTransition } from './consistency';
import { Floor, withFloorRetry } from './floor';
import { fromMatchStateItem, isFinal, isQueued, matchToApi, type MatchStateRecord } from './match-state';
import { bracketKeys } from '../data/bracket/scope';
import { activityItem, commandAudit, loadMatchState, loadTournament } from './support';
import type { CourtRecord, TournamentRecord } from '../data/repositories';
import { heldElsewhere, holderNamesFor, holderOf, venueOf } from '../workspace/venues';

type Mode = 'call' | 'replace';

/** Players are paged once per match in this window, however often it is called, undone and called again. */
const CALL_NOTICE_WINDOW_MS = 2 * 60_000;

const assertCallable = (ms: MatchStateRecord): void => {
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'The match is already final.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'The match is in progress.');
};

/** Pages the users linked to the players (match_ready), once per match per window: call, undo and call again pages once. */
const notifyCall = async (ctx: RequestContext, tx: Transaction, tournament: TournamentRecord, ms: MatchStateRecord, court: { id: string; name: string }): Promise<void> => {
  const t = tournament.id;
  const notice = await ctx.deps.table.get(keys.callNotice(t, ms.apiMatchId), { consistent: true });
  if (notice && typeof notice.notifiedAt === 'string' && ctx.now.getTime() - Date.parse(notice.notifiedAt) < CALL_NOTICE_WINDOW_MS) return;
  tx.put({ ...keys.callNotice(t, ms.apiMatchId), type: 'CallNotice', matchId: ms.apiMatchId, notifiedAt: ctx.now.toISOString(), [TTL_ATTRIBUTE]: Math.floor(ctx.now.getTime() / 1000) + 86_400 });
  for (const userId of await usersOfRegistrations(ctx.deps.repos, t, [ms.participant1Id, ms.participant2Id])) {
    tx.put(
      notificationItem(ctx, userId, {
        type: 'match_ready',
        title: 'Your match is being called',
        message: `${tournament.name}: please report to ${court.name}.`,
        data: { tournamentId: t, matchId: ms.apiMatchId, courtId: court.id },
      }),
    );
  }
};

/** POST (call) and PUT (replace) /courts/{c}/call. */
export const callCourtMatch = async (ctx: RequestContext, tournamentId: string, courtId: string, request: Schema<'CourtCallRequest'>, mode: Mode): Promise<ApiResponse> =>
  withFloorRetry(async () => {
    const now = ctx.now.toISOString();
    const ms = await loadMatchState(ctx.deps.table, tournamentId, request.matchId, now);
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    assertCallable(ms);
    const tournament = await loadTournament(ctx, tournamentId);
    const floor = await Floor.load(ctx, tournament, { matches: [ms], courtIds: [courtId], place: [ms.apiMatchId] });
    const court = floor.court(courtId);
    if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
    const foreign = heldElsewhere(court, tournament.id);
    if (foreign) throw errors.conflict('COURT_HELD_ELSEWHERE', `${court.name} is in use by another event at this venue.`);
    const override = request.override ? overrideOf(true, request.override.reason) : undefined;
    if (mode === 'call') floor.call(ms.apiMatchId, courtId, override);
    else floor.replace(ms.apiMatchId, courtId, override);
    const replaced = mode === 'replace' ? court.onDeck?.matchId : undefined;

    const tx = transaction(ctx.deps.table);
    floor.write(tx, new Set([ms.apiMatchId]));
    const written = putMatchState(tx, ms, floor.recordOf({ ...ms, updatedAt: now }, now), ctx);
    const overridden = floor.overriddenBlockers();
    const after = floor.courtAfter(courtId, now) as CourtRecord;
    const body: Schema<'CourtCallResult'> = { match: matchToApi(written), court: courtToApi(after, tournamentId), ...(overridden.length > 0 ? { overriddenBlockers: overridden } : {}) };
    const response = json(200, body, { etag: etag(written.ver) });
    await notifyCall(ctx, tx, tournament, ms, { id: courtId, name: court.name });
    const description = `Match ${ms.round}.${ms.matchNumber} called to ${court.name}${replaced ? ` (replacing ${replaced})` : ''}.`;
    tx.put(
      commandAudit(ctx, tournamentId, {
        action: mode === 'call' ? 'match.called' : 'match.call_replaced',
        entityType: 'match',
        entityId: ms.apiMatchId,
        description,
        metadata: {
          courtId,
          ...(replaced ? { replacedMatchId: replaced } : {}),
          overriddenBlockers: overridden.map((b) => b.code),
          ...(overridden.length > 0 && override ? { overrideReason: override.reason } : {}),
        },
      }),
    );
    tx.put(activityItem(ctx, tournamentId, 'match_called', description, ms.apiMatchId));
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, [ms]);
    return response;
  });

/** DELETE /courts/{c}/call?matchId=: the called match goes back to the queue and its people are free. */
export const undoCourtCall = async (ctx: RequestContext, tournamentId: string, courtId: string, matchId: string): Promise<ApiResponse> =>
  withFloorRetry(async () => {
    const now = ctx.now.toISOString();
    const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    if (ms.calledCourtId !== courtId) throw errors.conflict('NOT_CALLED', 'The match is not called to this court.');
    const floor = await Floor.load(ctx, await loadTournament(ctx, tournamentId), { matches: [ms], courtIds: [courtId] });
    floor.release(matchId, { promote: false });
    const tx = transaction(ctx.deps.table);
    floor.write(tx, new Set([matchId]));
    const written = putMatchState(tx, ms, floor.recordOf({ ...ms, updatedAt: now }, now), ctx);
    const after = floor.courtAfter(courtId, now) as CourtRecord;
    const response = json(200, { match: matchToApi(written), court: courtToApi(after, tournamentId) } satisfies Schema<'CourtCallResult'>, { etag: etag(written.ver) });
    tx.put(commandAudit(ctx, tournamentId, { action: 'match.call_undone', entityType: 'match', entityId: matchId, description: `Call of match ${ms.round}.${ms.matchNumber} to ${after.name} undone.`, metadata: { courtId } }));
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, [ms]);
    return response;
  });

/** Matches the board lists as waiting, at most this many (queue order). */
const BOARD_WAITING = 50;

/** GET /court-board: per court the current and on-deck match, and what blocks each waiting match now (with names). */
export const getCourtBoard = async (ctx: RequestContext, tournamentId: string): Promise<ApiResponse> => {
  await ensureFloorTransition(ctx, await loadTournament(ctx, tournamentId));
  const tournament = await loadTournament(ctx, tournamentId);
  const courts = (await ctx.deps.repos.courts.list(await venueOf(ctx, tournament))).sort((a, b) => a.number - b.number);
  // Only this tournament's refs: another event's match key is never read, even if its ids collide with ours.
  const refs = courts.flatMap((c) =>
    [c.currentMatch, c.onDeck].filter((r): r is NonNullable<CourtRecord['currentMatch']> => r !== undefined && (holderOf(r, c) ?? tournamentId) === tournamentId),
  );
  const held = refs.length > 0 ? await ctx.deps.table.batchGet(refs.map((r) => bracketKeys.matchState(tournamentId, r.scope, r.bracketMatchId)), { consistent: true }) : [];
  const byId = new Map(held.map(fromMatchStateItem).map((ms) => [ms.apiMatchId, ms]));
  const names = await holderNamesFor(ctx, tournament, courts);
  const page = await ctx.deps.table.query({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': gsiKeys.queuePartition(tournamentId) },
    Limit: BOARD_WAITING,
  });
  const waiting = page.items.map(fromMatchStateItem).filter(isQueued);
  const floor = await Floor.load(ctx, tournament, { matches: waiting, place: waiting.map((ms) => ms.apiMatchId) });
  const body: Schema<'CourtBoard'> = {
    courts: courts.map((court) => {
      const current = court.currentMatch ? byId.get(court.currentMatch.matchId) : undefined;
      const onDeck = court.onDeck ? byId.get(court.onDeck.matchId) : undefined;
      return { court: courtToApi(court, tournamentId, names), currentMatch: current ? matchToApi(current) : null, onDeckMatch: onDeck ? matchToApi(onDeck) : null, calledAt: onDeck ? (court.onDeck?.calledAt ?? null) : null };
    }),
    waiting: waiting.map((ms) => ({ match: matchToApi(ms), blockers: floor.preview(ms.apiMatchId) })),
  };
  return json(200, body);
};

/** Sunset of the deprecated announce alias (docs/api/guides/10-versioning.md: at least 180 days after the notice). */
const ANNOUNCE_DEPRECATED_AT = Date.UTC(2026, 10, 30) / 1000;
const ANNOUNCE_SUNSET = new Date(Date.UTC(2027, 4, 29)).toUTCString();

/**
 * POST /matches/{m}/announce, deprecated alias of Call to Court (R7, partner-exposed before slice 2a). A match on a
 * court or already called: its players are paged again. A waiting match with a planned court: it is called there.
 */
export const announceMatch = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<ApiResponse> => {
  const deprecation = { deprecation: `@${ANNOUNCE_DEPRECATED_AT}`, sunset: ANNOUNCE_SUNSET };
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  assertCallable(ms);
  const placedCourt = ms.courtId ?? ms.calledCourtId;
  if (!placedCourt) {
    if (!ms.plannedCourtId) throw errors.conflict('NO_COURT', 'The match has no court to be called to; call it to a court (POST /courts/{courtId}/call).');
    const called = await callCourtMatch(ctx, tournamentId, ms.plannedCourtId, { matchId }, 'call');
    const result = called.body as Schema<'CourtCallResult'>;
    return { ...called, body: result.match, headers: { ...called.headers, ...deprecation } };
  }
  const tournament = await loadTournament(ctx, tournamentId);
  const court = await ctx.deps.repos.courts.get(await venueOf(ctx, tournament), placedCourt);
  const tx = transaction(ctx.deps.table);
  // A match already on court keeps its state; only a called match gets a fresh call time.
  const written = putMatchState(tx, ms, { ...ms, ...(ms.courtId ? {} : { calledAt: now }), updatedAt: now }, ctx);
  await notifyCall(ctx, tx, tournament, ms, { id: placedCourt, name: court?.name ?? 'your court' });
  const response = json(200, matchToApi(written), { etag: etag(written.ver), ...deprecation });
  tx.put(commandAudit(ctx, tournamentId, { action: 'match.announced', entityType: 'match', entityId: matchId, description: `Players of match ${ms.round}.${ms.matchNumber} called again (deprecated announce).`, metadata: { courtId: placedCourt } }));
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};
