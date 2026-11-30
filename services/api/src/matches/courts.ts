// Court assignment (DDB 5.2, COR-06), unassignment, release and auto-assignment from the queue (AP10).
// The court and the match are claimed in one conditional transaction, so two assignments cannot share a court.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import type { CourtRecord, TournamentRecord } from '../data/repositories';
import { bracketKeys } from '../data/bracket/scope';
import { gsiKeys, keys } from '../data/keys';
import { TransactionConflictError, transaction, type Transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { activeBulkLease, andNotBulkLeased, bracketBusy, fromMatchStateItem, isFinal, matchToApi, refreshQueue, stampScoreEvent, toMatchStateItem, type MatchStateRecord } from './match-state';
import { checkInsOfDay } from '../workspace/registrations';
import { todayKey } from '../workspace/common';
import { commandAudit, isOrganizerLevel, loadMatchState, loadTournament } from './support';

type AssignmentBlocker = Schema<'AssignmentBlocker'>;

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

export const courtToApi = (court: CourtRecord): Schema<'Court'> =>
  defined({
    id: court.id,
    tournamentId: court.tournamentId,
    name: court.name,
    number: court.number,
    status: court.status,
    currentMatchId: court.currentMatch?.matchId ?? null,
    maintenanceReason: court.maintenanceReason ?? null,
    externalRefs: court.externalRefs?.length ? [...court.externalRefs] : undefined,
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


/** Court half of an assignment (DDB 5.2): the court must be available and hold no match (COR-06). */
export const claimCourt = (tx: Transaction, tournamentId: string, courtId: string, ms: MatchStateRecord, now: string): void => {
  tx.update(
    keys.court(tournamentId, courtId),
    'SET #status = :inUse, currentMatch = :current, updatedAt = :now ADD ver :one',
    {
      condition: 'attribute_exists(PK) AND #status = :available AND attribute_not_exists(currentMatch)',
      names: { '#status': 'status' },
      values: { ':inUse': 'in_use', ':available': 'available', ':current': { scope: ms.scope, matchId: ms.apiMatchId, bracketMatchId: ms.bracketMatchId }, ':now': now, ':one': 1 },
    },
    () => new ApiError(409, 'COURT_BUSY', { detail: 'The court is not available.', errors: [{ pointer: '/courtId', code: 'COURT_BUSY', detail: 'The court holds another match or is in maintenance.' }] }),
  );
};

export const releaseCourtItem = (tx: Transaction, tournamentId: string, courtId: string, matchId: string, now: string): void => {
  tx.update(keys.court(tournamentId, courtId), 'SET #status = :available, updatedAt = :now REMOVE currentMatch ADD ver :one', {
    condition: 'currentMatch.matchId = :m',
    names: { '#status': 'status' },
    values: { ':available': 'available', ':now': now, ':one': 1, ':m': matchId },
  });
};

/** Registration ids playing on other courts right now (PLAYER_BUSY, a soft blocker). */
const busyParticipants = async (ctx: RequestContext, tournamentId: string, exceptMatchId: string): Promise<Map<string, string>> => {
  const courts = await ctx.deps.repos.courts.list(tournamentId);
  const current = courts.filter((c) => c.currentMatch && c.currentMatch.matchId !== exceptMatchId);
  const items = await ctx.deps.table.batchGet(
    current.map((c) => bracketKeys.matchState(tournamentId, (c.currentMatch as NonNullable<CourtRecord['currentMatch']>).scope, (c.currentMatch as NonNullable<CourtRecord['currentMatch']>).bracketMatchId)),
    { consistent: true },
  );
  const busy = new Map<string, string>();
  for (const item of items) {
    const ms = fromMatchStateItem(item);
    if (isFinal(ms.status) || !ms.courtId) continue;
    for (const p of [ms.participant1Id, ms.participant2Id]) if (p) busy.set(p, ms.courtId);
  }
  return busy;
};

const participantsOf = (ms: MatchStateRecord): string[] => [ms.participant1Id, ms.participant2Id].filter((p): p is string => Boolean(p));

const minutesSetting = (tournament: TournamentRecord, name: string): number => {
  const value = tournament.settings?.[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};

/**
 * REST_TIME (soft): a participant finished a played match less than the tournament's minRestTimeMinutes ago.
 * Walkovers and BYEs are not played, so they do not count. One filtered Query of the bracket partition.
 */
const restBlockers = async (ctx: RequestContext, tournament: TournamentRecord, ms: MatchStateRecord, now: string): Promise<AssignmentBlocker[]> => {
  const restMinutes = minutesSetting(tournament, 'minRestTimeMinutes');
  const participants = participantsOf(ms);
  if (restMinutes <= 0 || participants.length === 0) return [];
  const values: Record<string, unknown> = { ':pk': keys.bracketPartition(tournament.id), ':prefix': 'S#', ':ms': 'MatchState', ':completed': 'completed' };
  participants.forEach((p, i) => {
    values[`:p${i}`] = p;
  });
  const list = participants.map((_p, i) => `:p${i}`).join(', ');
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    FilterExpression: `#type = :ms AND #status = :completed AND (participant1Id IN (${list}) OR participant2Id IN (${list}))`,
    ExpressionAttributeNames: { '#type': 'type', '#status': 'status' },
    ExpressionAttributeValues: values,
    ConsistentRead: true,
  });
  const nowMs = Date.parse(now);
  const blockers: AssignmentBlocker[] = [];
  for (const p of participants) {
    const last = items
      .map(fromMatchStateItem)
      .filter((m) => m.apiMatchId !== ms.apiMatchId && !m.bye && m.completedAt && (m.participant1Id === p || m.participant2Id === p))
      .reduce((max, m) => Math.max(max, Date.parse(m.completedAt as string)), 0);
    if (last === 0) continue;
    const restedMinutes = (nowMs - last) / 60_000;
    if (restedMinutes < restMinutes) {
      blockers.push({ code: 'REST_TIME', soft: true, detail: `Participant ${p} finished a match ${Math.floor(restedMinutes)} min ago (rest time ${restMinutes} min).` });
    }
  }
  return blockers;
};

/**
 * NOT_CHECKED_IN (soft): the tournament runs check-in today (at least one CHECKIN#<today># item) and a participant
 * registration is not fully present. Tournaments that do not use check-in are never blocked.
 */
const checkInBlockers = async (ctx: RequestContext, tournament: TournamentRecord, ms: MatchStateRecord): Promise<AssignmentBlocker[]> => {
  const participants = participantsOf(ms);
  if (participants.length === 0) return [];
  const checkIns = await checkInsOfDay(ctx, tournament.id, await todayKey(ctx, tournament));
  if (checkIns.size === 0) return [];
  return participants
    .filter((p) => checkIns.get(p)?.allPresent !== true)
    .map((p) => ({ code: 'NOT_CHECKED_IN' as const, soft: true, detail: `Participant ${p} is not checked in today.` }));
};

/** Every blocker for putting `ms` on `court` (hard: PARTICIPANT_MISSING, COURT_MAINTENANCE, COURT_BUSY; soft: the rest). */
export const assignmentBlockers = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  ms: MatchStateRecord,
  court: CourtRecord,
  busy: Map<string, string>,
): Promise<AssignmentBlocker[]> => {
  const blockers: AssignmentBlocker[] = [];
  if (!ms.participant1Id || !ms.participant2Id) blockers.push({ code: 'PARTICIPANT_MISSING', soft: false, detail: 'Both participants must be known.' });
  if (court.status === 'maintenance') blockers.push({ code: 'COURT_MAINTENANCE', soft: false, detail: court.maintenanceReason ?? 'The court is in maintenance.' });
  else if (court.currentMatch && court.currentMatch.matchId !== ms.apiMatchId) blockers.push({ code: 'COURT_BUSY', soft: false, detail: 'The court holds another match.' });
  for (const p of participantsOf(ms)) {
    const elsewhere = busy.get(p);
    if (elsewhere) blockers.push({ code: 'PLAYER_BUSY', soft: true, detail: `Participant ${p} is playing on court ${elsewhere}.` });
  }
  blockers.push(...(await restBlockers(ctx, tournament, ms, ctx.now.toISOString())));
  blockers.push(...(await checkInBlockers(ctx, tournament, ms)));
  return blockers;
};

const blockerError = (blockers: readonly AssignmentBlocker[]): ApiError =>
  new ApiError(409, blockers[0].code, {
    detail: blockers.map((b) => b.detail ?? b.code).join(' '),
    errors: blockers.map((b) => ({ pointer: '/courtId', code: b.code, detail: b.detail })),
    extensions: { blockers },
  });

/**
 * The blocker gate for putting `ms` on `court` (assign and start-with-court): hard blockers always refuse; soft ones
 * need `force` from an organizer. Returns the soft blockers that were overridden.
 */
export const assertCourtAllowed = async (ctx: RequestContext, tournamentId: string, ms: MatchStateRecord, court: CourtRecord, force: boolean): Promise<AssignmentBlocker[]> => {
  const tournament = await loadTournament(ctx, tournamentId);
  const blockers = await assignmentBlockers(ctx, tournament, ms, court, await busyParticipants(ctx, tournamentId, ms.apiMatchId));
  const hard = blockers.filter((b) => !b.soft);
  if (hard.length > 0) throw blockerError(hard);
  const soft = blockers.filter((b) => b.soft);
  if (soft.length > 0 && !force) throw blockerError(soft);
  if (soft.length > 0 && !isOrganizerLevel(ctx)) throw errors.forbidden('FORCE_NOT_ALLOWED', 'Only organizers can override assignment blockers.');
  return soft;
};

interface CourtAssignment {
  readonly written: MatchStateRecord;
  readonly court: CourtRecord;
  readonly overridden: AssignmentBlocker[];
  readonly tx: Transaction;
  readonly previous: MatchStateRecord;
}

/**
 * The checks and writes of a court assignment (DDB 5.2): blockers (hard always refuse; soft need `force` from an
 * organizer), the court claim, the previous court's release and the MatchState. The caller adds its audit and
 * idempotency items and commits with commitMatchWrites.
 */
export const planCourtAssignment = async (ctx: RequestContext, tournamentId: string, matchId: string, courtId: string, force: boolean): Promise<CourtAssignment> => {
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  if (isFinal(ms.status)) throw errors.conflict('MATCH_FINAL', 'A final match cannot be assigned to a court.');
  if (ms.status === 'in_progress') throw errors.conflict('MATCH_IN_PROGRESS', 'An in-progress match cannot be moved; release its court first.');
  const court = await ctx.deps.repos.courts.get(tournamentId, courtId);
  if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  if (ms.courtId === court.id) throw errors.conflict('ALREADY_ASSIGNED', 'The match is already on this court.');
  const soft = await assertCourtAllowed(ctx, tournamentId, ms, court, force);

  const tx = transaction(ctx.deps.table);
  claimCourt(tx, tournamentId, court.id, ms, now);
  if (ms.courtId) releaseCourtItem(tx, tournamentId, ms.courtId, matchId, now);
  const { queuedAt: _q, ...rest } = ms;
  const written = putMatchState(tx, ms, { ...rest, courtId: court.id, status: 'ready', updatedAt: now }, ctx);
  const courtAfter: CourtRecord = { ...court, status: 'in_use', currentMatch: { scope: ms.scope, matchId, bracketMatchId: ms.bracketMatchId }, ver: court.ver + 1, updatedAt: now };
  return { written, court: courtAfter, overridden: soft, tx, previous: ms };
};

/** PUT /matches/{m}/court-assignment. Moving a match releases its previous court in the same transaction. */
export const assignMatchCourt = async (ctx: RequestContext, tournamentId: string, matchId: string, request: Schema<'CourtAssignmentRequest'>): Promise<ApiResponse> => {
  const { written, court, overridden, tx, previous: ms } = await planCourtAssignment(ctx, tournamentId, matchId, request.courtId, request.force === true);
  const body: Schema<'CourtAssignmentResult'> = { match: matchToApi(written), court: courtToApi(court), ...(overridden.length > 0 ? { overriddenBlockers: overridden } : {}) };
  const response = json(200, body, { etag: etag(written.ver) });
  tx.put(
    commandAudit(ctx, tournamentId, {
      action: 'match.court_assigned',
      entityType: 'match',
      entityId: matchId,
      description: `Match ${ms.round}.${ms.matchNumber} assigned to ${court.name}.`,
      metadata: { courtId: court.id, previousCourtId: ms.courtId ?? null, overriddenBlockers: overridden.map((b) => b.code) },
    }),
  );
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};

/** DELETE /matches/{m}/court-assignment: back to the queue. */
export const unassignMatchCourt = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);
  assertVersion(ctx.ifMatch, ms.ver, { current: ms.ver });
  if (!ms.courtId) throw errors.conflict('NO_COURT_ASSIGNED', 'The match has no court.');
  if (ms.status !== 'ready' && ms.status !== 'scheduled') throw errors.conflict('MATCH_IN_PROGRESS', 'Only a match that has not started can be unassigned.');
  const tx = transaction(ctx.deps.table);
  releaseCourtItem(tx, tournamentId, ms.courtId, matchId, now);
  const { courtId: _c, ...rest } = ms;
  const written = putMatchState(tx, ms, refreshQueue({ ...rest, status: 'scheduled', updatedAt: now }, now), ctx);
  const response = json(200, matchToApi(written), { etag: etag(written.ver) });
  tx.put(commandAudit(ctx, tournamentId, { action: 'match.court_unassigned', entityType: 'match', entityId: matchId, description: `Match ${ms.round}.${ms.matchNumber} unassigned.`, metadata: { courtId: ms.courtId } }));
  withIdempotency(ctx, response)(tx);
  await commitMatchWrites(ctx, tx, [ms]);
  return response;
};

/** POST /courts/{c}/release: frees the court; a match that has not started goes back to the queue. */
export const releaseCourt = async (ctx: RequestContext, tournamentId: string, courtId: string): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  const court = await ctx.deps.repos.courts.get(tournamentId, courtId);
  if (!court) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  const tx = transaction(ctx.deps.table);
  const current = court.currentMatch;
  const written: MatchStateRecord[] = [];
  if (current) {
    releaseCourtItem(tx, tournamentId, courtId, current.matchId, now);
    const item = await ctx.deps.table.get(bracketKeys.matchState(tournamentId, current.scope, current.bracketMatchId), { consistent: true });
    if (item && item.courtId === courtId) {
      if (activeBulkLease(item, now)) throw bracketBusy();
      const ms = fromMatchStateItem(item);
      written.push(ms);
      const { courtId: _c, ...rest } = ms;
      putMatchState(tx, ms, refreshQueue({ ...rest, status: ms.status === 'ready' ? 'scheduled' : ms.status, updatedAt: now }, now), ctx);
    }
  } else if (court.status === 'in_use') {
    tx.update(keys.court(tournamentId, courtId), 'SET #status = :available, updatedAt = :now ADD ver :one', {
      condition: '#ver = :v',
      names: { '#status': 'status', '#ver': 'ver' },
      values: { ':available': 'available', ':now': now, ':one': 1, ':v': court.ver },
    });
  }
  const changed = tx.size > 0;
  const { currentMatch: _m, ...withoutMatch } = court;
  const released: CourtRecord = changed ? { ...withoutMatch, status: 'available', ver: court.ver + 1, updatedAt: now } : court;
  const response = json(200, courtToApi(released), { etag: etag(released.ver) });
  if (changed) {
    tx.put(commandAudit(ctx, tournamentId, { action: 'court.released', entityType: 'court', entityId: courtId, description: `${court.name} released.`, metadata: { matchId: current?.matchId ?? null } }));
    withIdempotency(ctx, response)(tx);
    await commitMatchWrites(ctx, tx, written);
  }
  const tournament = await ctx.deps.repos.tournaments.get(tournamentId);
  if (tournament) await autoAssignAfterRelease(ctx, tournament, courtId);
  return response;
};

/**
 * Assigns the first queued match (AP10, GSI2 QUEUE#t ascending) whose participants are not busy to a court that
 * just became free, when the tournament has `autoAssignEnabled`. A separate, best-effort command after the
 * completion commit (DDB 5.1): its own conditions keep it safe against concurrent manual assignment.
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
  const busy = await busyParticipants(ctx, tournamentId, '');
  const tournament = await loadTournament(ctx, tournamentId);
  const heldIds = tournament.settings.autoAssignHeldMatchIds;
  const held = new Set(Array.isArray(heldIds) ? heldIds.filter((id): id is string => typeof id === 'string') : []);
  for (const item of page.items) {
    const court = await ctx.deps.repos.courts.get(tournamentId, courtId);
    if (!court || court.status !== 'available' || court.currentMatch) return null;
    if (activeBulkLease(item, now)) continue;
    const ms = fromMatchStateItem(item);
    // A match the organizer put on hold stays queued until it is resumed.
    if (held.has(ms.apiMatchId)) continue;
    // Auto-assignment never overrides a blocker: a busy, resting or absent participant keeps the match queued.
    if ((await assignmentBlockers(ctx, tournament, ms, court, busy)).length > 0) continue;
    const tx = transaction(ctx.deps.table);
    claimCourt(tx, tournamentId, courtId, ms, now);
    const { queuedAt: _q, ...rest } = ms;
    tx.put(
      toMatchStateItem({ ...rest, courtId, status: 'ready', ver: ms.ver + 1, updatedAt: now }),
      andNotBulkLeased({ condition: '#ver = :v AND #status = :scheduled AND attribute_not_exists(courtId)', names: { '#ver': 'ver', '#status': 'status' }, values: { ':v': ms.ver, ':scheduled': 'scheduled' } }, now),
    );
    tx.put(commandAudit(ctx, tournamentId, { action: 'match.court_auto_assigned', entityType: 'match', entityId: ms.apiMatchId, description: `Auto-assigned match ${ms.round}.${ms.matchNumber} to ${court.name}.`, metadata: { courtId } }));
    try {
      await tx.commit();
      return ms.apiMatchId;
    } catch (err) {
      if (err instanceof TransactionConflictError || (err instanceof ApiError && err.code === 'COURT_BUSY')) continue;
      throw err;
    }
  }
  return null;
};
