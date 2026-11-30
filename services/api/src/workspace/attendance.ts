// Attendance per person per day (competition core, slice 2a): one `TOURN#t / ATT#<day>#<person>` item is the only
// check-in authority. A person checked in at the desk is present in every division they play that day; a doubles
// entry is ready only when both partners are present. The registration check-in routes are views over these items
// (presence per player, version = the sum of the people's versions, which only grows, so an old ETag never matches
// again). Leaving `present` while called or on court is refused until the call is undone (domain setAttendance).
import { setAttendance as decideAttendance, type AttendanceBook, type AttendanceDisposition, type FloorState } from '@courtmastr/domain';
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { RegistrationRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { TransactionConflictError, transaction, type Transaction } from '../data/transaction';
import { attendanceConditionParts, attendanceRecorded, blockerError, claimKey, FloorExpr, loadClaims, personConditionParts, withFloorRetry, type AttendanceItem } from '../matches/floor';
import { todayKey, withoutKeys } from './common';
import { personsOfPlayers, type Person } from './persons';

type Issue = Schema<'ConsistencyReport'>['issues'][number];

/** The registration-level view of one day's attendance (the shape the check-in routes and readers use). */
export interface CheckInRecord {
  readonly registrationId: string;
  readonly dateKey: string;
  readonly presence: Record<string, boolean>;
  readonly allPresent: boolean;
  readonly source: Schema<'CheckInSource'>;
  readonly checkedInAt: string;
  readonly ver: number;
}

const toItem = (item: Record<string, unknown>): AttendanceItem => withoutKeys(item) as unknown as AttendanceItem;

/** Attendance items of `personIds` on `day`, by person id. */
export const attendanceOf = async (ctx: RequestContext, tournamentId: string, day: string, personIds: readonly string[]): Promise<Map<string, AttendanceItem>> => {
  const unique = [...new Set(personIds)];
  if (unique.length === 0) return new Map();
  const items = await ctx.deps.table.batchGet(unique.map((p) => keys.attendance(tournamentId, day, p)), { consistent: true });
  return new Map(items.map(toItem).map((a) => [a.personId, a]));
};

/** Every attendance item of `day`, by person id. */
export const attendanceOfDay = async (ctx: RequestContext, tournamentId: string, day: string): Promise<Map<string, AttendanceItem>> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.attendanceDayPrefix(day) },
    ConsistentRead: true,
  });
  return new Map(items.map(toItem).map((a) => [a.personId, a]));
};

/** A registration's check-in for the day, derived from its people's attendance (null when none is recorded). */
export const checkInView = (
  reg: Pick<RegistrationRecord, 'id' | 'playerId' | 'partnerPlayerId'>,
  day: string,
  persons: ReadonlyMap<string, Person>,
  book: ReadonlyMap<string, AttendanceItem>,
): CheckInRecord | null => {
  const players = [reg.playerId, reg.partnerPlayerId].filter((p): p is string => Boolean(p));
  const records = players.map((p) => ({ playerId: p, item: persons.get(p) ? book.get((persons.get(p) as Person).personId) : undefined }));
  const recorded = records.filter((r) => r.item !== undefined) as { playerId: string; item: AttendanceItem }[];
  if (recorded.length === 0) return null;
  const presence = Object.fromEntries(records.map((r) => [r.playerId, r.item?.disposition === 'present']));
  const latest = recorded.reduce((a, b) => ((a.item.updatedAt ?? '') >= (b.item.updatedAt ?? '') ? a : b)).item;
  return {
    registrationId: reg.id,
    dateKey: day,
    presence,
    allPresent: players.every((p) => presence[p] === true),
    source: (latest.source as Schema<'CheckInSource'> | undefined) ?? 'admin',
    checkedInAt: latest.updatedAt ?? '',
    ver: recorded.reduce((sum, r) => sum + r.item.ver, 0),
  };
};

export interface AttendanceChange {
  readonly person: Person;
  readonly disposition: AttendanceDisposition;
  readonly version: number;
  readonly changed: boolean;
}

/**
 * Records a disposition for each person in one transaction. The same disposition again writes nothing (a second
 * desk); a change bumps the person's version. Conditions: the version read and, when leaving present, that the
 * person holds no claim. A lost race re-reads and decides again.
 */
export const recordAttendance = async (
  ctx: RequestContext,
  input: {
    tournament: TournamentRecord;
    day: string;
    people: readonly Person[];
    disposition: AttendanceDisposition;
    source: string;
    decorate?: (tx: Transaction) => void;
    /**
     * People whose attendance the write rests on without changing it (the other partner of a registration check-in):
     * their versions as read are conditions of the write, and `check` sees every version read (the If-Match, S3).
     */
    pinned?: readonly Person[];
    check?: (versions: ReadonlyMap<string, number>) => void;
  },
): Promise<AttendanceChange[]> =>
  withFloorRetry(async () => {
    const { tournament, day, people } = input;
    const now = ctx.now.toISOString();
    const ids = people.map((p) => p.personId);
    const pinnedIds = (input.pinned ?? []).map((p) => p.personId).filter((p) => !ids.includes(p));
    const [claims, current] = await Promise.all([loadClaims(ctx, tournament, ids), attendanceOf(ctx, tournament.id, day, [...ids, ...pinnedIds])]);
    input.check?.(new Map([...ids, ...pinnedIds].map((p) => [p, current.get(p)?.ver ?? 0])));
    const reveal = [...claims.values()].some((c) => c.matchId && c.tournamentId !== tournament.id) ? await ctx.authz.isOrgAdminOrPlatformAdmin() : true;
    const attendance: AttendanceBook = Object.fromEntries([...current].map(([p, a]) => [p, { disposition: a.disposition, version: a.ver }]));
    const persons: FloorState['persons'] = Object.fromEntries([...claims].map(([p, c]) => [p, c.matchId ? { matchId: c.matchId } : {}]));
    const tx = transaction(ctx.deps.table);
    for (const p of pinnedIds) {
      const ver = current.get(p)?.ver;
      tx.conditionCheck(keys.attendance(tournament.id, day, p), ver === undefined ? { condition: 'attribute_not_exists(PK)' } : { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': ver } });
    }
    const changes: AttendanceChange[] = [];
    for (const person of people) {
      const decision = decideAttendance({ courts: {}, matches: {}, persons, attendance }, { personId: person.personId, disposition: input.disposition });
      if (!decision.ok) {
        const claim = claims.get(person.personId);
        // R6: where a person plays in another competition is shown only to org and platform admins.
        const visible = reveal || claim?.tournamentId === tournament.id;
        throw blockerError(
          decision.conflicts.map((c) => ({
            code: 'PERSON_ON_COURT' as const,
            soft: false,
            detail: visible ? `${person.name} is called or on court; undo the call first.` : `${person.name} is busy in another competition.`,
            personId: person.personId,
            personName: person.name,
            courtId: visible ? (claim?.courtId ?? null) : null,
            courtName: visible ? (claim?.courtName ?? null) : null,
            conflictingMatchId: visible ? c.conflictingMatchId : null,
            nextFreeAt: null,
          })),
        );
      }
      const before = current.get(person.personId);
      const after = decision.state.attendance[person.personId];
      const changed = before?.disposition !== input.disposition;
      for (const c of decision.conditions) {
        const e = new FloorExpr();
        if (c.item === 'person') {
          tx.conditionCheck(claimKey(tournament, c.personId), { condition: personConditionParts(c.matchId, undefined, e), names: e.names, values: e.values });
        } else if (c.item === 'attendance' && !changed) {
          tx.conditionCheck(keys.attendance(tournament.id, day, c.personId), { condition: attendanceConditionParts(c, e), names: e.names, values: e.values });
        } else if (c.item === 'attendance') {
          const item: AttendanceItem = { personId: person.personId, playerId: person.playerId, dateKey: day, disposition: input.disposition, source: input.source, ver: after.version, updatedAt: now };
          tx.put({ ...keys.attendance(tournament.id, day, person.personId), type: 'Attendance', tournamentId: tournament.id, ...item }, { condition: attendanceConditionParts(c, e), names: e.names, values: e.values });
        }
      }
      changes.push({ person, disposition: input.disposition, version: after?.version ?? before?.ver ?? 0, changed });
    }
    input.decorate?.(tx);
    await tx.commit();
    return changes;
  });

/** One day's check-ins of every registration in `regs`, by registration id. */
export const checkInsOfRegistrations = async (ctx: RequestContext, tournamentId: string, day: string, regs: readonly RegistrationRecord[]): Promise<Map<string, CheckInRecord>> => {
  const book = await attendanceOfDay(ctx, tournamentId, day);
  if (book.size === 0) return new Map();
  const persons = await personsOfPlayers(ctx, tournamentId, regs.flatMap((r) => [r.playerId, r.partnerPlayerId].filter((p): p is string => Boolean(p))));
  const out = new Map<string, CheckInRecord>();
  for (const reg of regs) {
    const view = checkInView(reg, day, persons, book);
    if (view) out.set(reg.id, view);
  }
  return out;
};

/** The legacy per-registration check-in items (before slice 2a); only the transition below still reads them. */
const LEGACY_CHECKIN_PREFIX = 'CHECKIN#';

/**
 * Transition (slice 2a, R4): every legacy per-registration CHECKIN item becomes per-person attendance items for its day
 * (created only where the person has none: the desk's record wins) and is then deleted, one registration day per
 * transaction. A tournament that took attendance today and has no `requireCheckIn` setting yet gets it turned on, so
 * its gate behaves as before (R2). Idempotent; also run automatically on the first check-in or Match Control load.
 */
export const repairAttendance = async (ctx: RequestContext, tournament: TournamentRecord, repair: boolean): Promise<Issue[]> => {
  const legacy = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournament.id), ':prefix': LEGACY_CHECKIN_PREFIX },
    ConsistentRead: true,
  });
  const today = await todayKey(ctx, tournament);
  const issues: Issue[] = [];
  if (tournament.settings?.requireCheckIn === undefined && (legacy.some((i) => i.dateKey === today) || (await attendanceRecorded(ctx, tournament.id, today)))) {
    const issue: Issue = { matchId: tournament.id, code: 'CHECK_IN_SETTING', detail: 'Attendance was taken today: check-in becomes required (requireCheckIn), as it behaved before.', fixed: false };
    if (repair) {
      try {
        await transaction(ctx.deps.table)
          .update(keys.tournament(tournament.id), 'SET settings.requireCheckIn = :on ADD ver :one', { condition: 'attribute_exists(settings) AND attribute_not_exists(settings.requireCheckIn)', values: { ':on': true, ':one': 1 } })
          .commit();
        issue.fixed = true;
      } catch (err) {
        if (!(err instanceof TransactionConflictError)) throw err;
      }
    }
    issues.push(issue);
  }
  if (legacy.length === 0) return issues;
  const players = [...new Set(legacy.flatMap((item) => Object.keys((item.presence as Record<string, boolean> | undefined) ?? {})))];
  const persons = await personsOfPlayers(ctx, tournament.id, players);
  for (const item of legacy) {
    const day = String(item.dateKey);
    const presence = (item.presence as Record<string, boolean> | undefined) ?? {};
    const issue: Issue = { matchId: String(item.registrationId ?? ''), code: 'LEGACY_CHECK_IN', detail: `The check-in of ${day} is on the registration, not the people.`, fixed: false };
    if (!repair) {
      issues.push(issue);
      continue;
    }
    const people = Object.entries(presence)
      .map(([playerId, present]) => ({ person: persons.get(playerId), playerId, present }))
      .filter((p): p is { person: Person; playerId: string; present: boolean } => p.person !== undefined);
    const existing = await attendanceOf(ctx, tournament.id, day, people.map((p) => p.person.personId));
    const tx = transaction(ctx.deps.table);
    for (const { person, playerId, present } of people) {
      if (existing.has(person.personId)) continue;
      const att: AttendanceItem = { personId: person.personId, playerId, dateKey: day, disposition: present ? 'present' : 'absent', source: String(item.source ?? 'admin'), ver: 1, updatedAt: String(item.updatedAt ?? ctx.now.toISOString()) };
      tx.put({ ...keys.attendance(tournament.id, day, person.personId), type: 'Attendance', tournamentId: tournament.id, ...att }, { condition: 'attribute_not_exists(PK)' });
    }
    tx.delete({ PK: String(item.PK), SK: String(item.SK) });
    try {
      await tx.commit();
      issues.push({ ...issue, fixed: true });
    } catch (err) {
      // Recorded meanwhile at the desk: the next run converts the rest.
      if (!(err instanceof TransactionConflictError)) throw err;
      issues.push(issue);
    }
  }
  return issues;
};
