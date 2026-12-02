// League sessions (spec 05): the session item `TOURN#l / SESSION#s`, its hidden `league_session` category, lineup
// lock, close, reopen and the result hook every official result in a session passes through. The rules are the domain
// league functions; this module only turns their decisions into conditional writes.
import {
  closeSession as decideClose,
  lockLineup as decideLock,
  openSession,
  reopenSession as decideReopen,
  type AttendanceBook,
  type LeagueSession,
  type SessionResult,
  type StandingsRow,
  checkRelock,
  unlockLineup as decideUnlock,
  fixtureId as domainFixtureId,
} from '@courtmastr/domain';
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { CategoryRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { TransactionTooLargeError, transaction, type Transaction } from '../data/transaction';
import { ApiError, errors } from '../http/problem';
import { bracketKeys, parseScope } from '../data/bracket/scope';
import { resolveMatchRef, scoringConfigFor } from '../matches/support';
import { fromMatchStateItem, isFinal, type MatchStateRecord } from '../matches/match-state';
import { personIdOf } from '../workspace/persons';
import { tournamentAudit, withoutKeys } from '../workspace/common';

export interface LeagueSessionRecord extends LeagueSession {
  readonly tournamentId: string;
  readonly name: string;
  readonly day: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly categoryId: string;
  /** The league scoring rules copied at lock (decision 4): a later change to the league leaves the session alone. */
  readonly rules?: Record<string, unknown> | null;
  readonly lockedAt?: string | null;
  readonly closedAt?: string | null;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const NAMES = { '#ver': 'ver', '#state': 'state', '#counter': 'counter' } as const;

export const isLeague = (tournament: Pick<TournamentRecord, 'kind'>): boolean => tournament.kind === 'league';

export const assertLeague = (tournament: TournamentRecord): void => {
  if (!isLeague(tournament)) throw errors.conflict('NOT_A_LEAGUE', 'This competition is a tournament, not a league.');
};

export const sessionToApi = (s: LeagueSessionRecord): Schema<'LeagueSession'> => ({
  id: s.id,
  name: s.name,
  day: s.day,
  startAt: s.startAt,
  endAt: s.endAt,
  categoryId: s.categoryId,
  state: s.state,
  counter: s.counter,
  lineup: [...(s.lineup ?? [])],
  snapshotCount: s.snapshots.length,
  reopenReasons: [...s.reopenReasons],
  lockedAt: s.lockedAt ?? null,
  closedAt: s.closedAt ?? null,
  version: s.ver,
});

export const getSession = async (ctx: RequestContext, tournamentId: string, sessionId: string): Promise<LeagueSessionRecord | null> => {
  const item = await ctx.deps.table.get(keys.leagueSession(tournamentId, sessionId), { consistent: true });
  return item ? (withoutKeys(item) as unknown as LeagueSessionRecord) : null;
};

export const loadSession = async (ctx: RequestContext, tournamentId: string, sessionId: string): Promise<LeagueSessionRecord> => {
  const session = await getSession(ctx, tournamentId, sessionId);
  if (!session) throw errors.notFound('SESSION_NOT_FOUND', 'League session not found.');
  return session;
};

export const listSessions = async (ctx: RequestContext, tournamentId: string): Promise<LeagueSessionRecord[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.leagueSessionPrefix },
    ConsistentRead: true,
  });
  return items.map((i) => withoutKeys(i) as unknown as LeagueSessionRecord).sort((a, b) => a.startAt.localeCompare(b.startAt) || a.id.localeCompare(b.id));
};

/** A refused domain decision as the API problem (codes and extensions as the contract names them). */
export const sessionError = (result: Extract<SessionResult, { ok: false }>): ApiError => {
  switch (result.code) {
    case 'NOT_PRESENT':
      return new ApiError(409, 'NOT_PRESENT', { detail: 'Only people present today can be in the lineup.', extensions: { personIds: result.personIds } });
    case 'DUPLICATE_PERSON':
      return new ApiError(409, 'DUPLICATE_PERSON', { detail: 'A person is in the lineup twice.', extensions: { personIds: result.personIds } });
    case 'STALE_COUNTER':
      return new ApiError(409, 'STALE_COUNTER', { detail: 'A result just changed. Check the table and close again.', extensions: { counter: result.counter } });
    case 'REASON_REQUIRED':
      return errors.unprocessable('REASON_REQUIRED', 'Say why the session is reopened.');
    case 'SESSION_CLOSED':
      return errors.conflict('SESSION_CLOSED', 'The session is closed. Reopen it to change a result.');
    case 'ALREADY_CLOSED':
      return errors.conflict('ALREADY_CLOSED', 'The session is already closed.');
    case 'NOT_CLOSED':
      return errors.conflict('NOT_CLOSED', 'Only a closed session can be reopened.');
    case 'LINEUP_NOT_LOCKED':
      return errors.conflict('LINEUP_NOT_LOCKED', 'Lock the lineup first.');
    case 'LINEUP_LOCKED':
      return errors.conflict('LINEUP_LOCKED', 'The lineup is already locked.');
  }
};

const domainOf = (s: LeagueSessionRecord): LeagueSession => ({ id: s.id, state: s.state, lineup: s.lineup ? [...s.lineup] : null, counter: s.counter, snapshots: s.snapshots, reopenReasons: [...s.reopenReasons] });

/**
 * Decision 12: late is derived on read, never stored. A person is late for a session when they are present, not in
 * its lineup, and their attendance was recorded after the lineup was locked.
 */
export const isLateFor = (session: Pick<LeagueSessionRecord, 'lineup' | 'lockedAt'>, personId: string, attendance: { disposition: string; updatedAt?: string } | undefined): boolean =>
  attendance?.disposition === 'present' && Boolean(session.lockedAt) && !(session.lineup ?? []).includes(personId) && (attendance.updatedAt ?? '') > (session.lockedAt as string);

/**
 * The floor commands (assign, call, start) on the session's fixtures answer SESSION_CLOSED after close (decision 12a)
 * and LINEUP_NOT_LOCKED while the lineup is unlocked (5a-2c). A guard read that names the refusal; the floor write
 * itself holds the session locked (Floor.load guardSession), so a close or unlock that lands in between still wins.
 */
export const assertFixtureOpen = async (ctx: RequestContext, tournamentId: string, matchId: string): Promise<void> => {
  const ref = await resolveMatchRef(ctx.deps.table, tournamentId, matchId);
  const { categoryId, levelId } = parseScope(ref.scope);
  if (levelId !== null) return;
  const category = await ctx.deps.repos.categories.get(tournamentId, categoryId);
  if (category?.format !== 'league_session' || !category.leagueSessionId) return;
  const session = await getSession(ctx, tournamentId, category.leagueSessionId);
  if (session?.state === 'closed') throw sessionError({ ok: false, code: 'SESSION_CLOSED' });
  if (!session) return;
  // 5a-2c: an unlocked lineup may still change, so its fixtures stay off court until it is locked again.
  if (session.state === 'open') throw sessionError({ ok: false, code: 'LINEUP_NOT_LOCKED' });
  // 5c: a fixture someone withdrew from (or is absent for) that day cannot be put on court; no override.
  const item = await ctx.deps.table.get(bracketKeys.matchState(tournamentId, ref.scope, ref.bracketMatchId), { consistent: true });
  if (!item) return;
  const ms = fromMatchStateItem(item);
  if (isFinal(ms.status) || ms.status === 'in_progress') return;
  const people = await fixturePeople(ctx, tournamentId, ms);
  const attendance = people.length > 0 ? await ctx.deps.table.batchGet(people.map((p) => keys.attendance(tournamentId, session.day, p)), { consistent: true }) : [];
  const gone = attendance.filter((a) => GONE.has(String(a.disposition))).map((a) => String(a.personId));
  if (gone.length > 0) throw fixtureIncomplete(gone);
};

/** Withdrawn or absent that day: the person's unplayed fixtures are incomplete (5c, derived on read). */
const GONE = new Set(['withdrawn', 'absent']);

export const fixtureIncomplete = (personIds: string[]): ApiError =>
  new ApiError(409, 'FIXTURE_INCOMPLETE', { detail: 'Someone in this fixture withdrew or is absent today. It counts for nobody and cannot be played.', extensions: { personIds } });

/** True when an unplayed fixture has a withdrawn or absent person (decision 5c); it counts for nobody. */
export const isIncomplete = (status: MatchStateRecord['status'], people: readonly string[], disposition: (personId: string) => string | undefined): boolean =>
  !isFinal(status) && status !== 'in_progress' && people.some((p) => GONE.has(disposition(p) ?? ''));

/** The four person ids of a fixture, from its two side registrations. */
const fixturePeople = async (ctx: RequestContext, tournamentId: string, ms: MatchStateRecord): Promise<string[]> => {
  const regs = await Promise.all([ms.participant1Id, ms.participant2Id].filter((r): r is string => Boolean(r)).map((r) => ctx.deps.repos.registrations.get(tournamentId, r)));
  const playerIds = regs.flatMap((r) => (r ? [r.playerId, r.partnerPlayerId] : [])).filter((p): p is string => Boolean(p));
  const players = await Promise.all(playerIds.map((p) => ctx.deps.repos.players.get(tournamentId, p)));
  return players.map((p, i) => (p ? personIdOf(p) : playerIds[i]));
};

// ------------------------------------------------------------------ create

/** The session and its hidden category, in one transaction. */
export const createSession = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  input: Schema<'LeagueSessionCreate'>,
  respond: (session: LeagueSessionRecord) => (tx: Transaction) => void,
): Promise<LeagueSessionRecord> => {
  assertLeague(tournament);
  if (input.endAt <= input.startAt) throw errors.unprocessable('INVALID_TIME_RANGE', 'endAt must be after startAt.');
  const now = ctx.now.toISOString();
  const id = ctx.deps.ids.next();
  const categoryId = ctx.deps.ids.next();
  const category: CategoryRecord = {
    id: categoryId,
    tournamentId: tournament.id,
    name: input.name,
    type: 'doubles',
    gender: 'open',
    ageGroup: 'open',
    format: 'league_session',
    leagueSessionId: id,
    seedingEnabled: false,
    status: 'setup',
    poolQualifiedRegistrationIds: [],
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const session: LeagueSessionRecord = { ...openSession(id), tournamentId: tournament.id, name: input.name, day: input.day, startAt: input.startAt, endAt: input.endAt, categoryId, ver: 1, createdAt: now, updatedAt: now };
  await ctx.deps.repos.categories.create(category, (tx) => {
    tx.put({ ...keys.leagueSession(tournament.id, id), type: 'LeagueSession', ...session }, { condition: 'attribute_not_exists(PK)' });
    tx.put(tournamentAudit(ctx, tournament.id, { action: 'league.session_created', entityType: 'league_session', entityId: id, description: `Session ${input.name} on ${input.day}.` }));
    respond(session)(tx);
  });
  return session;
};

// ------------------------------------------------------------------ lineup

/**
 * Locks the lineup: the domain decides from the attendance read; the write holds `state = open` and the version read,
 * one ConditionCheck per person that their attendance is still present, and copies the league rules onto the session
 * and its category.
 */
export const lockLineup = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  current: LeagueSessionRecord,
  personIds: readonly string[],
  respond: (session: LeagueSessionRecord) => (tx: Transaction) => void,
  /** On a re-lock, the session's fixtures (with group and round) as read: started ones keep their pairs. */
  fixtures: readonly { group: number; round: number; match: MatchStateRecord }[] = [],
): Promise<LeagueSessionRecord> => {
  const now = ctx.now.toISOString();
  const unique = [...new Set(personIds)];
  const isStarted = (m: MatchStateRecord): boolean => isFinal(m.status) || m.status === 'in_progress';
  if (current.state === 'open' && current.lineup) {
    const check = checkRelock(current.id, current.lineup, personIds, fixtures.filter((f) => isStarted(f.match)));
    if (!check.ok) {
      const fixtureKeys = fixtures.filter((f) => check.fixtureIds.includes(domainFixtureId(current.id, f.group, f.round))).map((f) => f.match.fixtureKey ?? '');
      throw new ApiError(409, 'FIXTURE_STARTED', { detail: 'The new lineup changes the pairs of a fixture that has started.', extensions: { fixtureKeys } });
    }
  }
  const items = unique.length > 0 ? await ctx.deps.table.batchGet(unique.map((p) => keys.attendance(tournament.id, current.day, p)), { consistent: true }) : [];
  const book: AttendanceBook = Object.fromEntries(items.map((i) => [String(i.personId), { disposition: i.disposition as AttendanceBook[string]['disposition'], version: Number(i.ver) }]));
  const decision = decideLock(domainOf(current), book, personIds);
  if (!decision.ok) throw sessionError(decision);
  const rules = { ...scoringConfigFor(tournament, null, null) } as Record<string, unknown>;
  const next: LeagueSessionRecord = { ...current, ...decision.session, rules, lockedAt: now, ver: current.ver + 1, updatedAt: now };
  // One transaction holds the session, the category, the audit row and a check per person and unstarted fixture,
  // so a very large lineup passes DynamoDB's 100-item limit: refuse it as a 422, not a 500.
  try {
    const tx = transaction(ctx.deps.table);
    tx.update(
      keys.leagueSession(tournament.id, current.id),
      'SET #state = :locked, #lineup = :lineup, #rules = :rules, #lockedAt = :now, #updatedAt = :now, #ver = :next',
      { condition: '#ver = :ver AND #state = :open', names: { '#ver': NAMES['#ver'], '#state': NAMES['#state'], '#rules': 'rules', '#lineup': 'lineup', '#lockedAt': 'lockedAt', '#updatedAt': 'updatedAt' }, values: { ':locked': 'locked', ':open': 'open', ':lineup': next.lineup, ':rules': rules, ':now': now, ':ver': current.ver, ':next': next.ver } },
      () => errors.preconditionFailed('The session changed. Read it again.'),
    );
    // A fixture started after the read would join the kept set unseen: its version must still match.
    for (const { match: m } of fixtures.filter((f) => !isStarted(f.match))) {
      tx.conditionCheck(bracketKeys.matchState(tournament.id, m.scope, m.bracketMatchId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': m.ver } }, () =>
        errors.preconditionFailed('A fixture changed while the lineup was locked. Read the session again.'),
      );
    }
    for (const p of unique) {
      tx.conditionCheck(
        keys.attendance(tournament.id, current.day, p),
        { condition: '#disposition = :present', names: { '#disposition': 'disposition' }, values: { ':present': 'present' } },
        () => sessionError({ ok: false, code: 'NOT_PRESENT', personIds: [p] }),
      );
    }
    tx.update(
      keys.category(tournament.id, current.categoryId),
      'SET #override = :on, #scoring = :rules, #updatedAt = :now, #ver = #ver + :one',
      { condition: 'attribute_exists(PK)', names: { '#ver': 'ver', '#override': 'scoringOverrideEnabled', '#scoring': 'scoringConfig', '#updatedAt': 'updatedAt' }, values: { ':on': true, ':rules': rules, ':now': now, ':one': 1 } },
    );
    tx.put(tournamentAudit(ctx, tournament.id, { action: 'league.lineup_locked', entityType: 'league_session', entityId: current.id, description: `Lineup locked with ${unique.length} people.`, metadata: { lineup: next.lineup } }));
    respond(next)(tx);
    await tx.commit();
  } catch (err) {
    if (err instanceof TransactionTooLargeError) throw new ApiError(422, 'LINEUP_TOO_LARGE', { detail: 'This lineup is too large to lock in one step. Split the night into two sessions.', extensions: { people: unique.length } });
    throw err;
  }
  return next;
};

/**
 * Re-lock, step one (5c): locked back to open, keeping the lineup for the next lock's check. Refused while a fixture
 * is in play, since results are refused while the session is open; the fixtures' versions guard a start in between.
 */
export const unlockLineup = async (
  ctx: RequestContext,
  current: LeagueSessionRecord,
  fixtures: readonly MatchStateRecord[],
  respond: (session: LeagueSessionRecord) => (tx: Transaction) => void,
): Promise<LeagueSessionRecord> => {
  const now = ctx.now.toISOString();
  const decision = decideUnlock(domainOf(current));
  if (!decision.ok) throw sessionError(decision);
  const inPlay = fixtures.filter(isInPlay).map((m) => m.apiMatchId);
  if (inPlay.length > 0) throw fixturesInPlay(inPlay);
  const next: LeagueSessionRecord = { ...current, ...decision.session, lineup: current.lineup, ver: current.ver + 1, updatedAt: now };
  const tx = transaction(ctx.deps.table);
  tx.update(
    keys.leagueSession(current.tournamentId, current.id),
    'SET #state = :open, #updatedAt = :now, #ver = :next',
    { condition: '#ver = :ver AND #state = :locked', names: { '#ver': NAMES['#ver'], '#state': NAMES['#state'], '#updatedAt': 'updatedAt' }, values: { ':open': 'open', ':locked': 'locked', ':now': now, ':ver': current.ver, ':next': next.ver } },
    () => errors.preconditionFailed('The session changed. Read it again.'),
  );
  for (const m of fixtures.filter((f) => !isFinal(f.status))) {
    tx.conditionCheck(bracketKeys.matchState(current.tournamentId, m.scope, m.bracketMatchId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': m.ver } }, () =>
      fixturesInPlay([m.apiMatchId]),
    );
  }
  tx.put(tournamentAudit(ctx, current.tournamentId, { action: 'league.lineup_unlocked', entityType: 'league_session', entityId: current.id, description: 'Lineup unlocked for changes.' }));
  respond(next)(tx);
  await tx.commit();
  return next;
};

// ------------------------------------------------------------------ close and reopen

/** Called, on a court or being played: such a fixture blocks a close. An unstarted one does not. */
export const isInPlay = (m: Pick<MatchStateRecord, 'status' | 'courtId' | 'calledAt'>): boolean => !isFinal(m.status) && (m.status === 'in_progress' || Boolean(m.courtId) || Boolean(m.calledAt));

const fixturesInPlay = (matchIds: string[]): ApiError =>
  new ApiError(409, 'FIXTURES_IN_PLAY', { detail: 'A fixture is called, on court or in progress. Finish or undo it before closing.', extensions: { matchIds } });

/**
 * Closes with the standings computed for the counter read. The write holds `counter = :read AND state = locked`, so a
 * result that lands in between refuses the close (STALE_COUNTER) instead of storing a snapshot that disagrees.
 */
export const closeSession = async (
  ctx: RequestContext,
  current: LeagueSessionRecord,
  expectedCounter: number,
  standings: StandingsRow[],
  respond: (session: LeagueSessionRecord) => (tx: Transaction) => void,
  /** The session's fixtures as read with the standings (decision 12a). */
  fixtures: readonly MatchStateRecord[] = [],
): Promise<LeagueSessionRecord> => {
  const now = ctx.now.toISOString();
  const decision = decideClose(domainOf(current), expectedCounter, standings);
  if (!decision.ok) throw sessionError(decision);
  const inPlay = fixtures.filter(isInPlay).map((m) => m.apiMatchId);
  if (inPlay.length > 0) throw fixturesInPlay(inPlay);
  const next: LeagueSessionRecord = { ...current, ...decision.session, closedAt: now, ver: current.ver + 1, updatedAt: now };
  const tx = transaction(ctx.deps.table);
  tx.update(
    keys.leagueSession(current.tournamentId, current.id),
    'SET #state = :closed, #snapshots = :snapshots, #closedAt = :now, #updatedAt = :now, #ver = :next',
    {
      // The version too: a close read before another close and reopen would otherwise replace the snapshots it never saw.
      condition: '#counter = :read AND #state = :locked AND #ver = :ver',
      names: { ...NAMES, '#snapshots': 'snapshots', '#closedAt': 'closedAt', '#updatedAt': 'updatedAt' },
      values: { ':closed': 'closed', ':locked': 'locked', ':snapshots': next.snapshots, ':now': now, ':read': expectedCounter, ':ver': current.ver, ':next': next.ver },
    },
    () => new ApiError(409, 'STALE_COUNTER', { detail: 'A result just changed. Check the table and close again.' }),
  );
  // A fixture that is called or started after the read fails its version check, so the close never lands on one in play.
  for (const m of fixtures.filter((f) => !isFinal(f.status))) {
    tx.conditionCheck(bracketKeys.matchState(current.tournamentId, m.scope, m.bracketMatchId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': m.ver } }, () =>
      fixturesInPlay([m.apiMatchId]),
    );
  }
  tx.put(tournamentAudit(ctx, current.tournamentId, { action: 'league.session_closed', entityType: 'league_session', entityId: current.id, description: `Session closed (snapshot ${next.snapshots.length}).`, metadata: { counter: expectedCounter } }));
  respond(next)(tx);
  await tx.commit();
  return next;
};

export const reopenSession = async (
  ctx: RequestContext,
  current: LeagueSessionRecord,
  reason: string,
  respond: (session: LeagueSessionRecord) => (tx: Transaction) => void,
): Promise<LeagueSessionRecord> => {
  const now = ctx.now.toISOString();
  const decision = decideReopen(domainOf(current), reason);
  if (!decision.ok) throw sessionError(decision);
  const next: LeagueSessionRecord = { ...current, ...decision.session, closedAt: null, ver: current.ver + 1, updatedAt: now };
  const tx = transaction(ctx.deps.table);
  tx.update(
    keys.leagueSession(current.tournamentId, current.id),
    'SET #state = :locked, #reasons = :reasons, #closedAt = :null, #updatedAt = :now, #ver = :next',
    { condition: '#ver = :ver AND #state = :closed', names: { '#ver': NAMES['#ver'], '#state': NAMES['#state'], '#reasons': 'reopenReasons', '#closedAt': 'closedAt', '#updatedAt': 'updatedAt' }, values: { ':locked': 'locked', ':closed': 'closed', ':reasons': next.reopenReasons, ':null': null, ':now': now, ':ver': current.ver, ':next': next.ver } },
    () => errors.conflict('NOT_CLOSED', 'The session changed; read it again.'),
  );
  tx.put(tournamentAudit(ctx, current.tournamentId, { action: 'league.session_reopened', entityType: 'league_session', entityId: current.id, description: `Session reopened: ${reason}` }));
  respond(next)(tx);
  await tx.commit();
  return next;
};

// ------------------------------------------------------------------ result hook (decision 8)

/**
 * The hook finalise, correct and reset add to their transaction when the match is a league fixture: the session's
 * counter goes up, conditioned on `state = locked`. Read first so the refusal names why (closed or not locked); a
 * close that lands between the read and the write fails the condition and answers SESSION_CLOSED.
 */
export const sessionResultHook = async (ctx: RequestContext, tournamentId: string, category: Pick<CategoryRecord, 'format' | 'leagueSessionId'> | null): Promise<(tx: Transaction) => void> => {
  if (category?.format !== 'league_session' || !category.leagueSessionId) return () => undefined;
  const session = await loadSession(ctx, tournamentId, category.leagueSessionId);
  if (session.state === 'closed') throw sessionError({ ok: false, code: 'SESSION_CLOSED' });
  if (session.state !== 'locked') throw sessionError({ ok: false, code: 'LINEUP_NOT_LOCKED' });
  return (tx) =>
    tx.update(
      keys.leagueSession(tournamentId, session.id),
      'SET #counter = #counter + :one',
      { condition: '#state = :locked', names: { '#counter': 'counter', '#state': 'state' }, values: { ':one': 1, ':locked': 'locked' } },
      () => sessionError({ ok: false, code: 'SESSION_CLOSED' }),
    );
};
