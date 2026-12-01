// Registration lifecycle and check-in (E5). Status changes go through the action endpoints only (SEC-12): every
// transition names the statuses it may start from and writes conditioned on the version that was read. Check-in
// state lives on the people: one ATT#<day>#<person> item per person per tournament-local day (slice 2a,
// workspace/attendance.ts). The registration's check-in is derived from its people, and the stored registration
// status stays `approved` (the view derives checked_in from today's attendance).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { CategoryRecord, RegistrationRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { transaction, type Transaction } from '../data/transaction';
import { withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { registrationToApi } from '../views/workspace';
import { applyChanges, todayKey, tournamentAudit, versionedUpdate, withVersionRetry } from './common';
import { attendanceOf, checkInsOfRegistrations, checkInView, recordAttendance, type CheckInRecord } from './attendance';
import { bibsOfRegistrations } from './bibs';
import { personsOfPlayers } from './persons';

type Status = RegistrationRecord['status'];
export type CheckInSource = Schema<'CheckInSource'>;

export type { CheckInRecord } from './attendance';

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

/** The registration's check-in for `day`, derived from its people's attendance items (slice 2a). */
export const getCheckIn = async (ctx: RequestContext, tournamentId: string, day: string, registrationId: string): Promise<CheckInRecord | null> => {
  const reg = await ctx.deps.repos.registrations.get(tournamentId, registrationId);
  if (!reg) return null;
  const persons = await personsOfPlayers(ctx, tournamentId, playersOf(reg));
  return checkInView(reg, day, persons, await attendanceOf(ctx, tournamentId, day, [...persons.values()].map((p) => p.personId)));
};

/** All check-ins of one day, by registration id (every registration with a recorded person). */
/** Spec 05 decision 7: league fixture sides are not entries; every list, count and report leaves them out. */
export const isListedRegistration = (r: Pick<RegistrationRecord, 'source'>): boolean => r.source !== 'league_fixture';

/**
 * Spec 05: a league session's category and its fixture sides change through the league routes only; the category and
 * registration routes answer 409 LEAGUE_CATEGORY.
 */
export const assertNotLeagueCategory = (category: Pick<CategoryRecord, 'format'> | null | undefined, registration?: Pick<RegistrationRecord, 'source'> | null): void => {
  if (category?.format === 'league_session' || registration?.source === 'league_fixture') {
    throw errors.conflict('LEAGUE_CATEGORY', 'This belongs to a league session; use the league routes.');
  }
};

/** A league session's hidden category is not a division in lists and reports (spec 05). */
export const isListedCategory = (c: Pick<CategoryRecord, 'format'>): boolean => c.format !== 'league_session';

export const checkInsOfDay = async (ctx: RequestContext, tournamentId: string, day: string): Promise<Map<string, CheckInRecord>> =>
  checkInsOfRegistrations(ctx, tournamentId, day, await ctx.deps.repos.registrations.list(tournamentId));

/** The API view with the day's check-in folded in (status checked_in is derived, never stored). */
export const registrationView = (reg: RegistrationRecord, checkIn: CheckInRecord | null, bibs?: ReadonlyMap<string, number>): Schema<'Registration'> => {
  const base = withBibs(registrationToApi(reg), reg, bibs);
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
  registrationView(reg, await getCheckIn(ctx, tournament.id, await todayKey(ctx, tournament), reg.id), await bibsOfRegistrations(ctx, tournament.id, [reg]));

/**
 * Bibs belong to the person (slice 2a, R4): `bibNumber` is the first player's person bib and `participantBibs` lists
 * each player's. A legacy registration field is never shown; the transition moves it to the person.
 */
const withBibs = (view: Schema<'Registration'>, reg: RegistrationRecord, bibs?: ReadonlyMap<string, number>): Schema<'Registration'> => {
  const book = bibs ?? new Map<string, number>();
  const players = playersOf(reg).filter((p) => book.has(p));
  return { ...view, bibNumber: book.get(reg.playerId) ?? null, participantBibs: Object.fromEntries(players.map((p) => [p, book.get(p) as number])) };
};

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
    assertNotLeagueCategory(null, current);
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
 * Sets the presence of `playerIds` (present or absent) for the day, on each person's attendance item, so the person is
 * present in every division. With If-Match the registration's day version (the sum of its people's versions, 0 = none
 * yet) must match; without it a concurrent change is decided again on fresh state. Leaving present while called or on
 * court is refused (409 PERSON_ON_COURT).
 */
export const writePresence = async (
  ctx: RequestContext,
  input: { tournament: TournamentRecord; registration: RegistrationRecord; day: string; playerIds: readonly string[]; present: boolean; source: CheckInSource; decorate?: (tx: Transaction) => void },
): Promise<CheckInRecord> => {
  const { tournament, registration, day } = input;
  const players = [registration.playerId, registration.partnerPlayerId].filter((p): p is string => Boolean(p));
  const persons = await personsOfPlayers(ctx, tournament.id, [...new Set([...players, ...input.playerIds])]);
  const people = input.playerIds.map((p) => persons.get(p)).filter((p): p is NonNullable<typeof p> => p !== undefined);
  const pinned = players.map((p) => persons.get(p)).filter((p): p is NonNullable<typeof p> => p !== undefined);
  // S3: the If-Match (the sum of the people's versions) is checked on the versions the write is conditioned on.
  const check = (versions: ReadonlyMap<string, number>): void => assertVersion(ctx.ifMatch, [...new Set(pinned.map((p) => p.personId))].reduce((sum, p) => sum + (versions.get(p) ?? 0), 0));
  await recordAttendance(ctx, { tournament, day, people, pinned, check, disposition: input.present ? 'present' : 'absent', source: input.source, decorate: input.decorate });
  const after = await getCheckIn(ctx, tournament.id, day, registration.id);
  if (!after) throw errors.conflict('CHECK_IN_CHANGED', 'The check-in changed concurrently; reload and retry.');
  return after;
};

export const assertCheckInable = (reg: RegistrationRecord): void => {
  // League attendance is per person (recordPlayerAttendance), never per fixture side.
  assertNotLeagueCategory(null, reg);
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
