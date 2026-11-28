// Registration lifecycle and check-in (E5). Status changes go through the action endpoints only (SEC-12): every
// transition names the statuses it may start from and writes conditioned on the version that was read. Check-in
// state lives in one CHECKIN#<day>#<reg> item per tournament-local day (COR-07, COR-15, O17): presence is updated
// with nested SETs under a version condition, never rebuilt from client state, and the stored registration status
// stays `approved` (the view derives checked_in from today's item).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { RegistrationRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { transaction, type Transaction } from '../data/transaction';
import { withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { registrationToApi } from '../views/workspace';
import { applyChanges, todayKey, tournamentAudit, versionedUpdate, withVersionRetry, withoutKeys } from './common';

type Status = RegistrationRecord['status'];
export type CheckInSource = Schema<'CheckInSource'>;

export interface CheckInRecord {
  readonly registrationId: string;
  readonly dateKey: string;
  readonly presence: Record<string, boolean>;
  readonly allPresent: boolean;
  readonly source: CheckInSource;
  readonly checkedInAt: string;
  readonly ver: number;
}

export const registrationNotFound = (): Error => errors.notFound('REGISTRATION_NOT_FOUND', 'Registration not found.');

export const loadRegistration = async (ctx: RequestContext, tournamentId: string, registrationId: string): Promise<RegistrationRecord> => {
  const reg = await ctx.deps.repos.registrations.get(tournamentId, registrationId);
  if (!reg) throw registrationNotFound();
  return reg;
};

export const playersOf = (reg: Pick<RegistrationRecord, 'playerId' | 'partnerPlayerId'>): string[] => [reg.playerId, reg.partnerPlayerId].filter((p): p is string => Boolean(p));

/** Human label for audit descriptions: the team name, else the players' names; the id only when nothing resolves. */
export const registrationLabel = async (ctx: RequestContext, tournamentId: string, reg: RegistrationRecord): Promise<string> => {
  if (reg.teamName) return reg.teamName;
  const players = await Promise.all(playersOf(reg).map((p) => ctx.deps.repos.players.get(tournamentId, p)));
  const names = players.filter((p) => p !== null).map((p) => `${p.firstName} ${p.lastName}`.trim()).filter(Boolean);
  return names.length > 0 ? names.join(' / ') : reg.id;
};

export const getCheckIn = async (ctx: RequestContext, tournamentId: string, day: string, registrationId: string): Promise<CheckInRecord | null> => {
  const item = await ctx.deps.table.get(keys.checkIn(tournamentId, day, registrationId), { consistent: true });
  return item ? (withoutKeys(item) as unknown as CheckInRecord) : null;
};

/** All check-ins of one day, by registration id. */
export const checkInsOfDay = async (ctx: RequestContext, tournamentId: string, day: string): Promise<Map<string, CheckInRecord>> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.checkInDayPrefix(day) },
    ConsistentRead: true,
  });
  return new Map(items.map((item) => [String(item.registrationId), withoutKeys(item) as unknown as CheckInRecord]));
};

/** The API view with the day's check-in folded in (status checked_in is derived, never stored). */
export const registrationView = (reg: RegistrationRecord, checkIn: CheckInRecord | null): Schema<'Registration'> => {
  const base = registrationToApi(reg);
  if (!checkIn) return { ...base, isCheckedIn: false };
  const daily: Schema<'DailyCheckIn'> = { source: checkIn.source, checkedInAt: checkIn.checkedInAt, presence: checkIn.presence, version: checkIn.ver };
  return {
    ...base,
    status: reg.status === 'approved' && checkIn.allPresent ? 'checked_in' : base.status,
    isCheckedIn: checkIn.allPresent,
    participantPresence: checkIn.presence,
    checkInSource: checkIn.source,
    checkedInAt: checkIn.checkedInAt,
    dailyCheckIns: { [checkIn.dateKey]: daily },
  };
};

export const viewWithToday = async (ctx: RequestContext, tournament: TournamentRecord, reg: RegistrationRecord): Promise<Schema<'Registration'>> =>
  registrationView(reg, await getCheckIn(ctx, tournament.id, await todayKey(ctx, tournament), reg.id));

// ------------------------------------------------------------------ status transitions

export interface TransitionSpec {
  readonly from: readonly Status[];
  readonly to: Status;
  readonly action: string;
  readonly describe: (reg: RegistrationRecord) => string | Promise<string>;
  readonly extra?: (reg: RegistrationRecord) => Record<string, unknown>;
}

/** A status action: allowed source statuses, versioned write, REGPENDING index kept in step, audit in the same transaction. */
export const transitionRegistration = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  registrationId: string,
  spec: TransitionSpec,
  metadata?: Record<string, unknown>,
): Promise<ApiResponse> =>
  withVersionRetry(ctx, async () => {
    const current = await loadRegistration(ctx, tournament.id, registrationId);
    assertVersion(ctx.ifMatch, current.ver);
    if (current.status === spec.to && !spec.from.includes(current.status)) {
      return json200(await viewWithToday(ctx, tournament, current), current.ver);
    }
    if (!spec.from.includes(current.status)) {
      throw errors.conflict('INVALID_REGISTRATION_STATUS', `A ${current.status} registration cannot be moved to ${spec.to}.`);
    }
    const now = ctx.now.toISOString();
    const changes: Record<string, unknown> = { status: spec.to, ...(spec.extra?.(current) ?? {}) };
    const indexChanges: Record<string, unknown> =
      spec.to === 'pending' ? gsiKeys.registrationPending(current.registeredAt, tournament.id, current.id) : current.status === 'pending' ? { GSI2PK: null, GSI2SK: null } : {};
    const next = applyChanges(current, changes, now, current.ver + 1);
    const response = json200(await viewWithToday(ctx, tournament, next), next.ver);
    const tx = transaction(ctx.deps.table);
    versionedUpdate(tx, keys.registration(tournament.id, current.id), current.ver, { ...changes, ...indexChanges }, now, {
      extraCondition: '#status = :fromStatus',
      extraNames: { '#status': 'status' },
      extraValues: { ':fromStatus': current.status },
    });
    tx.put(tournamentAudit(ctx, tournament.id, { action: spec.action, entityType: 'registration', entityId: current.id, description: await spec.describe(current), ...(metadata ? { metadata } : {}) }));
    withIdempotency(ctx, response)(tx);
    await tx.commit();
    return response;
  });

const json200 = (body: Schema<'Registration'>, ver: number): ApiResponse => ({ status: 200, body, headers: { etag: etag(ver) } });

// ------------------------------------------------------------------ check-in (COR-07)

export const sourceOf = (ctx: RequestContext): CheckInSource => {
  if (ctx.principal.kind === 'volunteer') return ctx.principal.mode === 'kiosk' ? 'kiosk' : 'volunteer';
  return 'admin';
};

/**
 * Sets the presence of `playerIds` (true or false) on the day's item. New item: conditional put; existing item:
 * nested SETs under `ver = :read`. With If-Match the day's version must match (0 = no item yet); without it a
 * concurrent change is retried, and other players' presence written meanwhile is kept (no rebuild).
 */
export const writePresence = async (
  ctx: RequestContext,
  input: { tournament: TournamentRecord; registration: RegistrationRecord; day: string; playerIds: readonly string[]; present: boolean; source: CheckInSource; decorate?: (tx: Transaction) => void },
): Promise<CheckInRecord> =>
  withVersionRetry(ctx, async () => {
    const { tournament, registration, day } = input;
    const players = playersOf(registration);
    const current = await getCheckIn(ctx, tournament.id, day, registration.id);
    assertVersion(ctx.ifMatch, current?.ver ?? 0);
    const now = ctx.now.toISOString();
    const presence: Record<string, boolean> = { ...(current?.presence ?? {}) };
    for (const p of input.playerIds) presence[p] = input.present;
    const allPresent = players.every((p) => presence[p] === true);
    const conflict = (): Error => errors.preconditionFailed('The check-in changed since it was read.');
    const tx = transaction(ctx.deps.table);
    const key = keys.checkIn(tournament.id, day, registration.id);
    let next: CheckInRecord;
    if (!current) {
      next = { registrationId: registration.id, dateKey: day, presence, allPresent, source: input.source, checkedInAt: now, ver: 1 };
      tx.put({ ...key, type: 'CheckIn', tournamentId: tournament.id, categoryId: registration.categoryId, ...next, updatedAt: now }, { condition: 'attribute_not_exists(PK)' }, conflict);
    } else {
      const names: Record<string, string> = { '#presence': 'presence', '#ver': 'ver' };
      const values: Record<string, unknown> = { ':read': current.ver, ':next': current.ver + 1, ':all': allPresent, ':source': input.source, ':now': now };
      const sets = input.playerIds.map((p, i) => {
        names[`#p${i}`] = p;
        values[`:v${i}`] = input.present;
        return `#presence.#p${i} = :v${i}`;
      });
      tx.update(key, `SET ${[...sets, '#ver = :next', 'allPresent = :all', '#source = :source', 'updatedAt = :now'].join(', ')}`, { condition: '#ver = :read', names: { ...names, '#source': 'source' }, values }, conflict);
      next = { ...current, presence, allPresent, source: input.source, ver: current.ver + 1 };
    }
    input.decorate?.(tx);
    await tx.commit();
    return next;
  });

export const assertCheckInable = (reg: RegistrationRecord): void => {
  if (reg.status !== 'approved') throw errors.conflict('REGISTRATION_NOT_APPROVED', `A ${reg.status} registration cannot be checked in.`);
};

/** True when the registration is a participant of its category's bracket (delete is refused then; withdraw instead). */
export const inBracket = async (ctx: RequestContext, reg: RegistrationRecord): Promise<boolean> => {
  const { listMatchStates } = await import('../matches/match-list');
  return (await listMatchStates(ctx, reg.tournamentId, { categoryId: reg.categoryId, registrationId: reg.id })).length > 0;
};

/** RegLink items (AP7) for a changed player set: delete the old links, put the new ones. */
export const relink = (tx: Transaction, reg: RegistrationRecord, nextPlayers: readonly string[]): void => {
  const before = playersOf(reg);
  for (const p of before.filter((p) => !nextPlayers.includes(p))) tx.delete(keys.regLink(reg.tournamentId, reg.id, p));
  for (const p of nextPlayers.filter((p) => !before.includes(p))) {
    tx.put({
      ...keys.regLink(reg.tournamentId, reg.id, p),
      ...gsiKeys.regLinkByPlayer(p, reg.registeredAt, reg.tournamentId, reg.id),
      type: 'RegLink',
      tournamentId: reg.tournamentId,
      registrationId: reg.id,
      playerId: p,
      categoryId: reg.categoryId,
    });
  }
};
