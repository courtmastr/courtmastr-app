// Merge requests (E5, DDB section 1): MERGEREQ#m/META moves pending -> approved -> executing -> completed (or
// pending -> rejected), each step a conditional update on the status and version that were read (COR-13). An open
// request marks its source player `pending_merge`, so one source has at most one open request. The reviewer must not
// be the requester (SEC-07). Execution holds a lease while it repoints the roster, moves the stats contributions and
// retires the source identity; every step is idempotent, so an expired lease is resumed by the next execute call.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { Item } from '../data/table';
import { isConditionalCheckFailed } from '../data/table';
import { transaction, type Transaction } from '../data/transaction';
import { errors } from '../http/problem';
import { withoutKeys } from './common';
import { getGlobalPlayer, type GlobalPlayerRecord } from './global-players';
import { recomputePlayerStats } from './stats';

export type MergeStatus = 'pending' | 'approved' | 'rejected' | 'executing' | 'completed';

export interface MergeRequestRecord {
  readonly id: string;
  readonly sourcePlayerId: string;
  readonly targetPlayerId: string;
  readonly requestedBy: string;
  readonly requestedByRole: Schema<'MergeRequestRole'>;
  readonly status: MergeStatus;
  readonly reason?: string | null;
  readonly reviewedBy?: string | null;
  readonly reviewedAt?: string | null;
  readonly reviewNote?: string | null;
  readonly completedAt?: string | null;
  readonly conflictingUserIds: boolean;
  readonly conflictOverrideConfirmed?: boolean;
  readonly leaseUntil?: string;
  readonly result?: Record<string, number>;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const MERGE_STATUSES: readonly MergeStatus[] = ['pending', 'approved', 'executing', 'rejected', 'completed'];
export const MERGE_LEASE_MS = 5 * 60_000;

export const mergeRequestNotFound = (): Error => errors.notFound('MERGE_REQUEST_NOT_FOUND', 'Merge request not found.');
const changed = (): Error => errors.conflict('MERGE_REQUEST_CHANGED', 'The merge request changed concurrently; reload and retry.');

export const mergeRequestItem = (record: MergeRequestRecord): Item => ({
  ...keys.mergeRequest(record.id),
  ...gsiKeys.mergeRequestByStatus(record.status, record.createdAt, record.id),
  type: 'MergeRequest',
  ...Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined)),
});

export const getMergeRequest = async (ctx: RequestContext, id: string): Promise<MergeRequestRecord | null> => {
  const item = await ctx.deps.table.get(keys.mergeRequest(id), { consistent: true });
  return item ? (withoutKeys(item) as unknown as MergeRequestRecord) : null;
};

export const requireMergeRequest = async (ctx: RequestContext, id: string): Promise<MergeRequestRecord> => {
  const record = await getMergeRequest(ctx, id);
  if (!record) throw mergeRequestNotFound();
  return record;
};

/** `executing` is internal: the API shows it as approved until the merge completes. */
export const mergeRequestToApi = (m: MergeRequestRecord): Schema<'MergeRequest'> => ({
  id: m.id,
  sourcePlayerId: m.sourcePlayerId,
  targetPlayerId: m.targetPlayerId,
  requestedBy: m.requestedBy,
  requestedByRole: m.requestedByRole,
  status: m.status === 'executing' ? 'approved' : m.status,
  reason: m.reason ?? null,
  reviewedBy: m.reviewedBy ?? null,
  reviewedAt: m.reviewedAt ?? null,
  completedAt: m.completedAt ?? null,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
  conflictingUserIds: m.conflictingUserIds,
  ...(m.conflictOverrideConfirmed !== undefined ? { conflictOverrideConfirmed: m.conflictOverrideConfirmed } : {}),
});

/** Adds the status move (from -> to) to `tx`: conditioned on status and version, GSI2 moved to the new status. */
export const moveMergeRequest = (tx: Transaction, current: MergeRequestRecord, to: MergeStatus, changes: Record<string, unknown>, now: string): MergeRequestRecord => {
  const next = { ...current, ...changes, status: to, ver: current.ver + 1, updatedAt: now } as MergeRequestRecord;
  const names: Record<string, string> = { '#status': 'status', '#ver': 'ver' };
  const values: Record<string, unknown> = { ':to': to, ':from': current.status, ':read': current.ver, ':next': next.ver, ':now': now, ...gsiValues(next) };
  const sets = ['#status = :to', '#ver = :next', 'updatedAt = :now', 'GSI2PK = :gsiPk', 'GSI2SK = :gsiSk'];
  Object.entries(changes).forEach(([field, value], index) => {
    names[`#c${index}`] = field;
    values[`:c${index}`] = value;
    sets.push(`#c${index} = :c${index}`);
  });
  tx.update(keys.mergeRequest(current.id), `SET ${sets.join(', ')}`, { condition: '#status = :from AND #ver = :read', names, values }, changed);
  return next;
};

const gsiValues = (m: MergeRequestRecord): Record<string, string> => {
  const g = gsiKeys.mergeRequestByStatus(m.status, m.createdAt, m.id);
  return { ':gsiPk': g.GSI2PK, ':gsiSk': g.GSI2SK };
};

/** Sets the source player's identityStatus (from -> to) inside `tx`, bumping its version. */
export const setIdentityStatus = (tx: Transaction, playerId: string, from: GlobalPlayerRecord['identityStatus'], to: GlobalPlayerRecord['identityStatus'], now: string, onFail: () => Error): void => {
  tx.update(
    keys.globalPlayer(playerId),
    'SET identityStatus = :to, updatedAt = :now ADD ver :one',
    { condition: 'identityStatus = :from', values: { ':to': to, ':from': from, ':now': now, ':one': 1 } },
    onFail,
  );
};

/** Checks both identities can take part in a merge (exist, distinct, not merged, active). */
export const loadMergePair = async (ctx: RequestContext, sourceId: string, targetId: string): Promise<{ source: GlobalPlayerRecord; target: GlobalPlayerRecord }> => {
  if (sourceId === targetId) throw errors.unprocessable('SAME_PLAYER', 'A player cannot be merged into itself.');
  const [source, target] = await Promise.all([getGlobalPlayer(ctx, sourceId), getGlobalPlayer(ctx, targetId)]);
  if (!source || !target) throw errors.unprocessable('PLAYER_NOT_FOUND', 'sourcePlayerId and targetPlayerId must name global players.');
  for (const p of [source, target]) {
    if (p.identityStatus === 'merged' || p.mergedIntoPlayerId) throw errors.conflict('PLAYER_MERGED', `Player ${p.id} is already merged.`);
    if (p.isActive === false) throw errors.conflict('PLAYER_INACTIVE', `Player ${p.id} is not active.`);
  }
  return { source, target };
};

class AlreadyRepointed extends Error {}

/**
 * The merge itself (idempotent; run while the lease is held): roster entries of the source point at the target,
 * the per-tournament stats contributions move (the target's own contribution wins on a clash) and both STATS items are
 * recomputed, the target inherits the source's user when it has none, and the source leaves the directory as merged.
 */
export const performMerge = async (ctx: RequestContext, request: MergeRequestRecord): Promise<Record<string, number>> => {
  const { table } = ctx.deps;
  const source = await getGlobalPlayer(ctx, request.sourcePlayerId);
  const target = await getGlobalPlayer(ctx, request.targetPlayerId);
  if (!source || !target) throw errors.conflict('PLAYER_NOT_FOUND', 'A player of this merge no longer exists.');
  const now = ctx.now.toISOString();
  const finalUserId = target.userId ?? source.userId ?? null;

  // 1. Roster entries (GSI1 GPLAYER#source).
  const roster = await table.queryAll({
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
    ExpressionAttributeValues: { ':pk': `GPLAYER#${source.id}`, ':prefix': 'TPLAYER#' },
  });
  let rosterMoved = 0;
  for (const item of roster) {
    const tournamentId = String(item.tournamentId);
    const playerId = String(item.id);
    const index = gsiKeys.rosterByGlobalPlayer(target.id, tournamentId, playerId);
    const tx = transaction(table).update(
      keys.player(tournamentId, playerId),
      'SET globalPlayerId = :target, GSI1PK = :pk, GSI1SK = :sk, userId = :user, updatedAt = :now',
      { condition: 'globalPlayerId = :source', values: { ':target': target.id, ':source': source.id, ':pk': index.GSI1PK, ':sk': index.GSI1SK, ':user': finalUserId, ':now': now } },
      () => new AlreadyRepointed(),
    );
    const oldUser = typeof item.userId === 'string' ? item.userId : null;
    if (oldUser !== finalUserId) {
      if (oldUser) tx.delete(keys.userTournamentPlayer(oldUser, tournamentId, playerId));
      if (finalUserId) tx.put({ ...keys.userTournamentPlayer(finalUserId, tournamentId, playerId), type: 'UserTournamentPlayer', userId: finalUserId, tournamentId, playerId, linkedAt: now });
    }
    try {
      await tx.commit();
      rosterMoved += 1;
    } catch (err) {
      // Already repointed by an earlier run that lost its lease: nothing to do.
      if (!(err instanceof AlreadyRepointed)) throw err;
    }
  }

  // 2. Stats contributions (TSTAT#t), then STATS of both identities.
  const contributions = await table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.globalPlayerPartition(source.id), ':prefix': keys.playerTournamentStatsPrefix },
    ConsistentRead: true,
  });
  let statsMoved = 0;
  for (const item of contributions) {
    const tournamentId = String(item.SK).slice(keys.playerTournamentStatsPrefix.length);
    const { PK: _pk, SK: _sk, ...rest } = item;
    try {
      await table.put({ Item: { ...rest, ...keys.playerTournamentStats(target.id, tournamentId), playerId: target.id, mergedFrom: source.id }, ConditionExpression: 'attribute_not_exists(PK)' });
      statsMoved += 1;
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
    await table.delete({ Key: keys.playerTournamentStats(source.id, tournamentId) });
  }
  await recomputePlayerStats(ctx, target.id);
  await recomputePlayerStats(ctx, source.id);

  // 3. Identities: the target inherits the source's user if it has none; the source retires (no GSI3 keys).
  const tx = transaction(table);
  if (!target.userId && source.userId) {
    tx.update(keys.globalPlayer(target.id), 'SET userId = :user, isVerified = :true, updatedAt = :now ADD ver :one', {
      condition: 'attribute_not_exists(userId) OR userId = :null',
      values: { ':user': source.userId, ':true': true, ':now': now, ':one': 1, ':null': null },
    });
    tx.delete(keys.userPlayerLink(source.userId, source.id));
    tx.put({ ...keys.userPlayerLink(source.userId, target.id), type: 'UserPlayerLink', userId: source.userId, playerId: target.id, linkedAt: now });
  }
  tx.update(
    keys.globalPlayer(source.id),
    'SET identityStatus = :merged, mergedIntoPlayerId = :target, isActive = :false, updatedAt = :now ADD ver :one REMOVE GSI3PK, GSI3SK',
    { values: { ':merged': 'merged', ':target': target.id, ':false': false, ':now': now, ':one': 1 } },
  );
  await tx.commit();
  return { rosterEntriesRepointed: rosterMoved, statsContributionsMoved: statsMoved };
};
