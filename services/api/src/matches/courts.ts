// Court assignment (DDB 5.2, COR-06), unassignment, release and auto-assignment from the queue (AP10).
// The court, the person claims and the match are written in one conditional transaction through the floor rules
// (matches/floor.ts), so two assignments cannot share a court and a person cannot be on two courts.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import type { CourtCurrentMatch, CourtRecord, TournamentRecord } from '../data/repositories';
import { bracketKeys } from '../data/bracket/scope';
import { gsiKeys, keys } from '../data/keys';
import { TransactionConflictError, transaction, type Transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { activeBulkLease, andNotBulkLeased, bracketBusy, fromMatchStateItem, isFinal, matchToApi, stampScoreEvent, toMatchStateItem, type MatchStateRecord } from './match-state';
import { Floor, withFloorRetry } from './floor';
import { commandAudit, loadMatchState, loadTournament } from './support';
import { venueOf } from '../workspace/venues';

type AssignmentBlocker = Schema<'AssignmentBlocker'>;

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** The tournament holding a court ref. Refs written before slice 3 name none; their court is the venue of that tournament (venue id = tournament id). */
export const holderOf = (ref: CourtCurrentMatch, court: CourtRecord): string | null => ref.tournamentId ?? (court.venueId as string | undefined) ?? null;

/** The ref of another tournament on this court (current match first), or null when the court is free or ours. */
export const heldElsewhere = (court: CourtRecord, tournamentId: string): CourtCurrentMatch | null =>
  [court.currentMatch, court.onDeck].find((r): r is CourtCurrentMatch => r !== undefined && (holderOf(r, court) ?? tournamentId) !== tournamentId) ?? null;

/**
 * The court as `tournamentId` sees it (spec 03 ruling): `tournamentId` comes from the route. Another tournament's
 * match at the shared venue shows as `in_use` plus `heldBy`, never as a match id.
 */
export const courtToApi = (court: CourtRecord, tournamentId: string): Schema<'Court'> => {
  const own = (r: CourtCurrentMatch | undefined): CourtCurrentMatch | undefined => (r && (holderOf(r, court) ?? tournamentId) === tournamentId ? r : undefined);
  const foreign = heldElsewhere(court, tournamentId);
  const current = own(court.currentMatch);
  const onDeck = own(court.onDeck) as CourtRecord['onDeck'];
  return defined({
    id: court.id,
    tournamentId,
    venueId: court.venueId,
    name: court.name,
    number: court.number,
    status: foreign && court.status !== 'maintenance' ? 'in_use' : court.status,
    currentMatchId: current?.matchId ?? null,
    onDeckMatchId: onDeck?.matchId ?? null,
    onDeckCalledAt: onDeck?.calledAt ?? null,
    heldBy: foreign ? { holderName: foreign.holderName ?? 'Another event' } : undefined,
    maintenanceReason: court.maintenanceReason ?? null,
    externalRefs: court.externalRefs?.length ? [...court.externalRefs] : undefined,
    version: court.ver,
    createdAt: court.createdAt,
    updatedAt: court.updatedAt,
  });
};

/** The court as its venue's org sees it: no tournament and no matches. */
export const venueCourtToApi = (court: CourtRecord): Schema<'VenueCourt'> => ({
  id: court.id,
  venueId: court.venueId,
  name: court.name,
  number: court.number,
  status: court.status,
  version: court.ver,
  createdAt: court.createdAt,
  updatedAt: court.updatedAt,
});

/**
 * Puts the next MatchState conditioned on the version that was read and on no live bulk-lease fence (all non-point
 * direct writers; commit with commitMatchWrites so a fenced match maps to BRACKET_BUSY).
 */
export const putMatchState = (tx: Transaction, previous: MatchStateRecord, next: MatchStateRecord, ctx: RequestContext): MatchStateRecord => {
  const written = { ...stampScoreEvent(ctx.scoreEvent, previous, next), ver: previous.ver + 1 };
  tx.put(toMatchStateItem(written), andNotBulkLeased({ condition: '#ver = :expectedVer', names: { '#ver': 'ver' }, values: { ':expectedVer': previous.ver } }, ctx.now.toISOString()), () =>
    ctx.ifMatch !== null ? errors.preconditionFailed('The match changed since it was read.') : errors.conflict('MATCH_CHANGED', 'The match changed concurrently; reload and retry.'),
  );
  return written;
};

/**
 * Commits a direct MatchState write. When it fails because a bulk bracket flush fenced one of `states` after it was
 * read, the failure is reported as 409 BRACKET_BUSY instead of a version conflict (DDB 4.2 bulk mode).
 */
export const commitMatchWrites = async (ctx: RequestContext, tx: Transaction, states: readonly MatchStateRecord[]): Promise<void> => {
  try {
    await tx.commit();
  } catch (err) {
    if (states.length > 0 && (err instanceof ApiError || err instanceof TransactionConflictError)) {
      const now = ctx.now.toISOString();
      const items = await ctx.deps.table.batchGet(
        states.map((ms) => bracketKeys.matchState(ms.tournamentId, ms.scope, ms.bracketMatchId)),
        { consistent: true },
      );
      if (items.some((item) => activeBulkLease(item, now))) throw bracketBusy();
    }
    throw err;
  }
};



/** An organizer override must name its reason (it is recorded in the audit). */
export const overrideOf = (force: boolean | undefined, reason: string | undefined): { reason: string } | undefined => {
  if (force !== true) return undefined;
  const trimmed = reason?.trim() ?? '';
  if (!trimmed) throw errors.unprocessable('OVERRIDE_REASON_REQUIRED', 'An override needs a reason.');
  return { reason: trimmed };
};

interface CourtAssignment {
  readonly written: MatchStateRecord;
  readonly court: CourtRecord;
  readonly overridden: AssignmentBlocker[];
  readonly tx: Transaction;
  readonly previous: MatchStateRecord;
}

/**
 * The checks and writes of a court assignment (DDB 5.2) through the domain floor rules: court and person overlap
 * always refuse; rest and attendance need an organizer override with a reason. The court, the person claims and the
 * previous court's release are written once each; the caller adds its audit and idempotency items and commits with
 * commitMatchWrites inside withFloorRetry.
 */
export const planCourtAssignment = async (ctx: RequestContext, tournamentId: string, matchId: string, courtId: string, override?: { reason: string }): Promise<CourtAssignment> => {
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'A final match cannot be assigned to a court.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'An in-progress match cannot be moved; release its court first.');
  if (ms.courtId === courtId) throw errors.conflict('ALREADY_ASSIGNED', 'The match is already on this court.');
  const floor = await Floor.load(ctx, await loadTournament(ctx, tournamentId), { matches: [ms], courtIds: [courtId], place: [matchId] });
  if (!floor.court(courtId)) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  floor.assign(matchId, courtId, override);
  const tx = transaction(ctx.deps.table);
  floor.write(tx, new Set([matchId]));
  const written = putMatchState(tx, ms, floor.recordOf({ ...ms, updatedAt: now }, now), ctx);
  return { written, court: floor.courtAfter(courtId, now) as CourtRecord, overridden: floor.overriddenBlockers(), tx, previous: ms };
};

/** PUT /matches/{m}/court-assignment. Moving a match releases its previous court in the same transaction. */
export const assignMatchCourt = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'CourtAssignmentRequest'>): Promise<ApiResponse> => {
  const override = overrideOf(request.force, request.overrideReason);
  return withFloorRetry(async () => {
    const { written, court, overridden, tx, previous: ms } = await planCourtAssignment(ctx, tournamentId, matchId, request.courtId, override);
    const body: Schema<'CourtAssignmentResult'> = { match: matchToApi(written), court: courtToApi(court, tournamentId), ...(overridden.length > 0 ? { overriddenBlockers: overridden } : {}) };
    const response = json(200, body, { etag: etag(written.ver) });
    tx.put(
      commandAudit(ctx, tournamentId, {
        action: 'match.court_assigned',
        entityType: 'match',
        entityId: matchId,
        description: `Match ${ms.round}.${ms.matchNumber} assigned to ${court.name}.`,
        metadata: {
          courtId: court.id,
          previousCourtId: ms.courtId ?? null,
          overriddenBlockers: overridden.map((b) => b.code),
          ...(overridden.length > 0 && override ? { overrideReason: override.reason } : {}),
        },
      }),
    );
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, [ms]);
    return response;
  });
};

/** DELETE /matches/{m}/court-assignment: back to the queue. */
export const unassignMatchCourt = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<ApiResponse> =>
  withFloorRetry(async () => {
    const now = ctx.now.toISOString();
    const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
    assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
    if (!ms.courtId) throw errors.conflict('NO_COURT_ASSIGNED', 'The match has no court.');
    if (ms.status !== 'ready' && ms.status !== 'scheduled') throw errors.conflict('MATCH_IN_PROGRESS', 'Only a match that has not started can be unassigned.');
    const floor = await Floor.load(ctx, await loadTournament(ctx, tournamentId), { matches: [ms] });
    floor.release(matchId, { promote: false });
    const tx = transaction(ctx.deps.table);
    floor.write(tx, new Set([matchId]));
    const written = putMatchState(tx, ms, floor.recordOf({ ...ms, updatedAt: now }, now), ctx);
    const response = json(200, matchToApi(written), { etag: etag(written.ver) });
    tx.put(commandAudit(ctx, tournamentId, { action: 'match.court_unassigned', entityType: 'match', entityId: matchId, description: `Match ${ms.round}.${ms.matchNumber} unassigned.`, metadata: { courtId: ms.courtId } }));
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, [ms]);
    return response;
  });

/** POST /courts/{c}/release: frees the court; a match that has not started goes back to the queue. The on-deck call stays. */
export const releaseCourt = async (ctx: RequestContext, tournamentId: string, courtId: string): Promise<ApiResponse> => {
  const response = await withFloorRetry(async () => {
    const now = ctx.now.toISOString();
    const venueId = await venueOf(ctx, tournamentId);
    const court = await ctx.deps.repos.courts.get(venueId, courtId);
    if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
    const tx = transaction(ctx.deps.table);
    const current = court.currentMatch;
    const written: MatchStateRecord[] = [];
    let released: CourtRecord = court;
    if (current) {
      const item = await ctx.deps.table.get(bracketKeys.matchState(tournamentId, current.scope, current.bracketMatchId), { consistent: true });
      if (item && activeBulkLease(item, now)) throw bracketBusy();
      const ms = item ? fromMatchStateItem(item) : null;
      const holds = ms !== null && ms.apiMatchId === current.matchId && ms.courtId === courtId;
      const floor = await Floor.load(ctx, await loadTournament(ctx, tournamentId), { matches: holds && ms ? [ms] : [], courtIds: [courtId] });
      if (holds && ms) {
        // A match in play keeps its people until it completes; only the court is freed (R1).
        if (ms.status === 'in_progress') floor.vacate(ms.apiMatchId);
        else floor.release(ms.apiMatchId, { promote: false });
        floor.write(tx, new Set([ms.apiMatchId]));
        written.push(ms);
        putMatchState(tx, ms, floor.recordOf({ ...ms, updatedAt: now }, now), ctx);
      } else {
        floor.releaseStale(courtId, 'current');
        floor.write(tx, new Set());
      }
      released = floor.courtAfter(courtId, now) ?? court;
    } else if (court.status === 'in_use') {
      tx.update(keys.court(venueId, courtId), 'SET #status = :available, updatedAt = :now ADD ver :one', {
        condition: '#ver = :v',
        names: { '#status': 'status', '#ver': 'ver' },
        values: { ':available': 'available', ':now': now, ':one': 1, ':v': court.ver },
      });
      released = { ...court, status: 'available', ver: court.ver + 1, updatedAt: now };
    }
    const result = json(200, courtToApi(released, tournamentId), { etag: etag(released.ver) });
    if (tx.size > 0) {
      tx.put(commandAudit(ctx, tournamentId, { action: 'court.released', entityType: 'court', entityId: courtId, description: `${court.name} released.`, metadata: { matchId: current?.matchId ?? null } }));
      withIdempotency(ctx, result)(tx);
      await commitMatchWrites(ctx, tx, written);
    }
    return result;
  });
  const tournament = await ctx.deps.repos.tournaments.get(tournamentId);
  if (tournament) await autoAssignAfterRelease(ctx, tournament, courtId);
  return response;
};

/**
 * Assigns the first queued match (AP10, GSI2 QUEUE#t ascending) that the floor rules allow to a court that just
 * became free, when the tournament has `autoAssignEnabled`. A separate, best-effort command after the completion
 * commit (DDB 5.1): its own conditions keep it safe against concurrent manual assignment. It never overrides.
 */
export const autoAssignAfterRelease = async (ctx: RequestContext, tournament: TournamentRecord, courtId: string): Promise<string | null> => {
  if (tournament.settings.autoAssignEnabled !== true) return null;
  try {
    return await autoAssignCourt(ctx, tournament.id, courtId);
  } catch (err) {
    ctx.logger.warn('auto-assign failed', { tournamentId: tournament.id, courtId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
};

export const autoAssignCourt = async (ctx: RequestContext, tournamentId: string, courtId: string): Promise<string | null> => {
  const now = ctx.now.toISOString();
  const page = await ctx.deps.table.query({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': gsiKeys.queuePartition(tournamentId) },
    Limit: 25,
  });
  if (page.items.length === 0) return null;
  const tournament = await loadTournament(ctx, tournamentId);
  const heldIds = tournament.settings.autoAssignHeldMatchIds;
  const held = new Set(Array.isArray(heldIds) ? heldIds.filter((id): id is string => typeof id === 'string') : []);
  for (const item of page.items) {
    if (activeBulkLease(item, now)) continue;
    const queued = fromMatchStateItem(item);
    // A match the organizer put on hold stays queued until it is resumed.
    if (held.has(queued.apiMatchId)) continue;
    const ms = await loadMatchState(ctx.deps.table, tournamentId, queued.apiMatchId, now);
    if (ms.status !== 'scheduled' || ms.courtId || ms.calledCourtId) continue;
    const floor = await Floor.load(ctx, tournament, { matches: [ms], courtIds: [courtId], place: [ms.apiMatchId] });
    const court = floor.court(courtId);
    if (!court || court.status !== 'available' || court.currentMatch || court.onDeck) return null;
    try {
      // Auto-assignment never overrides a blocker: a busy, resting or absent person keeps the match queued.
      floor.assign(ms.apiMatchId, courtId);
    } catch (err) {
      if (err instanceof ApiError) continue;
      throw err;
    }
    const tx = transaction(ctx.deps.table);
    floor.write(tx, new Set([ms.apiMatchId]));
    tx.put(
      toMatchStateItem({ ...floor.recordOf(ms, now), ver: ms.ver + 1, updatedAt: now }),
      andNotBulkLeased({ condition: '#ver = :v AND #status = :scheduled AND attribute_not_exists(courtId)', names: { '#ver': 'ver', '#status': 'status' }, values: { ':v': ms.ver, ':scheduled': 'scheduled' } }, now),
    );
    tx.put(commandAudit(ctx, tournamentId, { action: 'match.court_auto_assigned', entityType: 'match', entityId: ms.apiMatchId, description: `Auto-assigned match ${ms.round}.${ms.matchNumber} to ${court.name}.`, metadata: { courtId } }));
    try {
      await tx.commit();
      return ms.apiMatchId;
    } catch (err) {
      if (err instanceof TransactionConflictError) continue;
      throw err;
    }
  }
  return null;
};
