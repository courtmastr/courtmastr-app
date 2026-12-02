// League fixtures (spec 05): per fixture, two doubles registrations (the pairs, source `league_fixture`, approved)
// and one two-entry stage named `fx-<key>`. Idempotent: registrations that exist are kept, and the stage is found by
// name. publishLeagueFixtures (5a-2) creates them and plans them on the session day through the venue-day ledger.
import type { Schema } from '@courtmastr/api-types';
import { rotatingDoublesFixtures } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { bracketKeys } from '../data/bracket/scope';
import type { RegistrationRecord } from '../data/repositories';
import { body, callerActorId, json } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { addFixtureStage } from '../matches/bracket-service';
import { loadMatchState, loadTournament } from '../matches/support';
import { transaction, type Transaction } from '../data/transaction';
import { isFinal } from '../matches/match-state';
import { playersOf, relink } from '../workspace/registrations';
import { etag } from '../middleware/conditional';
import { runLedgerCommand } from '../schedule/commands';
import { generateChange, planVenueDay, type Unscheduled } from '../schedule/generate';
import { venueDayView } from '../schedule/venue-day';
import { assertLeague, isInPlay, loadSession, sessionError, type LeagueSessionRecord } from './session';
import { loadRoster, type Roster } from './standings';

/** `<session>-G<g>-R<r>`: the API Id pattern has no `#` (decision 6). */
export const fixtureKeyOf = (sessionId: string, group: number, round: number): string => `${sessionId}-G${group}-R${round}`;

/**
 * The publish read the session once: every write it makes holds that read (CP-193). Locked, and locked by the same
 * lock (lockedAt), so an unlock, a re-lock or a close in between refuses the write instead of using a stale lineup.
 */
const holdSession = (tx: Transaction, session: LeagueSessionRecord): void => {
  tx.conditionCheck(
    keys.leagueSession(session.tournamentId, session.id),
    { condition: '#state = :locked AND #lockedAt = :lockedAt', names: { '#state': 'state', '#lockedAt': 'lockedAt' }, values: { ':locked': 'locked', ':lockedAt': session.lockedAt ?? '' } },
    () => errors.preconditionFailed('The session was unlocked, re-locked or closed while its fixtures were published. Read it again.'),
  );
};

const playersOfPair = (pair: readonly [string, string], roster: Roster): [string, string] =>
  pair.map((personId) => roster.playerOfPerson.get(personId) ?? personId) as [string, string];

const ensureRegistration = async (ctx: RequestContext, session: LeagueSessionRecord, id: string, pair: readonly [string, string], roster: Roster): Promise<void> => {
  const now = ctx.now.toISOString();
  const [playerId, partnerPlayerId] = playersOfPair(pair, roster);
  const record: RegistrationRecord = {
    id,
    tournamentId: session.tournamentId,
    categoryId: session.categoryId,
    participantType: 'player',
    playerId,
    partnerPlayerId,
    status: 'approved',
    source: 'league_fixture',
    registeredBy: callerActorId(ctx),
    registeredAt: now,
    createdAt: now,
    ver: 1,
  };
  try {
    await ctx.deps.repos.registrations.create(record);
  } catch (err) {
    // A retried publish finds the side already there.
    if (!(await ctx.deps.repos.registrations.get(session.tournamentId, id))) throw err;
  }
};

/**
 * After a re-lock the rotation can give an unstarted fixture new pairs: its sides are rewritten, conditioned on the
 * match being unchanged since it was read, so a start landing in between is refused instead of playing stale pairs.
 * A started fixture keeps its pairs (the re-lock refused any change to them, FIXTURE_STARTED).
 */
const rewriteSides = async (ctx: RequestContext, session: LeagueSessionRecord, key: string, matchId: string, sides: readonly [readonly [string, string], readonly [string, string]], roster: Roster): Promise<void> => {
  const t = session.tournamentId;
  const ids = [`fx-${key}-A`, `fx-${key}-B`] as const;
  const regs = await Promise.all(ids.map((id) => ctx.deps.repos.registrations.get(t, id)));
  const wanted = sides.map((pair) => playersOfPair(pair, roster));
  const same = (a: readonly string[], b: readonly string[]): boolean => [...a].sort().join() === [...b].sort().join();
  // A pair is a set: Dee and Cal is the same side as Cal and Dee.
  const stale = regs.map((reg, i) => (reg && !same(playersOf(reg), wanted[i]!) ? reg : null));
  if (stale.every((reg) => reg === null)) return;
  const match = await loadMatchState(ctx.deps.table, t, matchId);
  if (isFinal(match.status) || match.status === 'in_progress') {
    throw new ApiError(409, 'FIXTURE_STARTED', { detail: 'This fixture has started; its pairs cannot change.', extensions: { fixtureKeys: [key] } });
  }
  // Called or on a court with the old pairs: the floor holds those people, so it comes off court first.
  if (isInPlay(match)) throw new ApiError(409, 'FIXTURES_IN_PLAY', { detail: 'Take this fixture off court before its pairs change.', extensions: { matchIds: [matchId] } });
  const now = ctx.now.toISOString();
  const tx = transaction(ctx.deps.table);
  holdSession(tx, session);
  tx.conditionCheck(bracketKeys.matchState(t, match.scope, match.bracketMatchId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': match.ver } }, () =>
    new ApiError(412, 'PRECONDITION_FAILED', { detail: 'A fixture changed while it was published. Publish again.' }),
  );
  stale.forEach((reg, i) => {
    if (!reg) return;
    const [playerId, partnerPlayerId] = wanted[i]!;
    tx.update(
      keys.registration(t, reg.id),
      'SET #playerId = :p, #partnerPlayerId = :q, #updatedAt = :now, #ver = #ver + :one',
      { condition: '#ver = :ver', names: { '#playerId': 'playerId', '#partnerPlayerId': 'partnerPlayerId', '#updatedAt': 'updatedAt', '#ver': 'ver' }, values: { ':p': playerId, ':q': partnerPlayerId, ':now': now, ':one': 1, ':ver': reg.ver } },
      () => new ApiError(412, 'PRECONDITION_FAILED', { detail: 'A fixture side changed while it was published. Publish again.' }),
    );
    relink(tx, reg, [playerId, partnerPlayerId]);
  });
  await tx.commit();
};

/** Creates the session's rotating-doubles fixtures (no slots). Returns fixture key to match id, and leftover people. */
export const createSessionFixtures = async (ctx: RequestContext, session: LeagueSessionRecord, roster: Roster): Promise<{ matchIds: Map<string, string>; incomplete: string[] }> => {
  if (session.state === 'open' || !session.lineup) throw sessionError({ ok: false, code: 'LINEUP_NOT_LOCKED' });
  if (session.state === 'closed') throw sessionError({ ok: false, code: 'SESSION_CLOSED' });
  const { fixtures, incomplete } = rotatingDoublesFixtures(session.id, session.lineup);
  const matchIds = new Map<string, string>();
  for (const f of fixtures) {
    const key = fixtureKeyOf(session.id, f.group, f.round);
    await ensureRegistration(ctx, session, `fx-${key}-A`, f.sideA, roster);
    await ensureRegistration(ctx, session, `fx-${key}-B`, f.sideB, roster);
    const matchId = await addFixtureStage(ctx, { tournamentId: session.tournamentId, categoryId: session.categoryId, name: `fx-${key}`, registrationIds: [`fx-${key}-A`, `fx-${key}-B`], fixture: { key, group: f.group } });
    if (!matchId) throw new ApiError(500, 'FIXTURE_NOT_CREATED', { detail: `Fixture ${key} has no match.` });
    await rewriteSides(ctx, session, key, matchId, [f.sideA, f.sideB], roster);
    matchIds.set(key, matchId);
  }
  return { matchIds, incomplete };
};

/**
 * POST .../league-sessions/{s}/fixtures: creates the session's fixtures, then plans the session's hidden category on
 * the session day as one ledger command (If-Match is the ledger version). The fixtures are created after the version
 * check, so a refused request leaves nothing behind; a retry finds them and plans only what is not planned yet.
 */
export const publishLeagueFixtures = async (ctx: RequestContext): Promise<ApiResponse> => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  assertLeague(await loadTournament(ctx, tournamentId));
  const session = await loadSession(ctx, tournamentId, sessionId);
  const request = body<Schema<'LeagueFixturesRequest'>>(ctx);
  let created: { matchIds: Map<string, string>; incomplete: string[] } = { matchIds: new Map(), incomplete: [] };
  let unscheduled: readonly Unscheduled[] = [];
  return runLedgerCommand(
    ctx,
    async (input) => {
      created = await createSessionFixtures(ctx, session, await loadRoster(ctx, tournamentId));
      // The hidden category holds this session's fixtures only.
      const plan = await planVenueDay(ctx, input, { categoryIds: [session.categoryId], mode: 'sequential', startAt: request.startAt ?? session.startAt, endAt: request.endAt ?? session.endAt });
      unscheduled = plan.unscheduled;
      const change = await generateChange(ctx, input, plan, {
        action: 'league.fixtures_published',
        entityId: session.id,
        description: `Fixtures of ${session.name} published: ${plan.result.assignments.length} planned, ${plan.unscheduled.length} unscheduled.`,
        metadata: { sessionId: session.id, fixtures: created.matchIds.size, planned: plan.result.assignments.length, unscheduled: plan.unscheduled.length },
      });
      return change && { ...change, extra: (tx) => {
        change.extra?.(tx);
        holdSession(tx, session);
      } };
    },
    {
      tournamentId,
      day: session.day,
      // The fixtures are newer than the command's match list, so the view reads the matches again.
      respond: async (run) =>
        json(
          200,
          {
            fixtures: [...created.matchIds].map(([key, matchId]) => ({ key, matchId })),
            incomplete: created.incomplete,
            unscheduled: [...unscheduled],
            venueDay: await venueDayView(ctx, run.day, run.next, undefined, run.holders),
          } satisfies Schema<'LeagueFixturesResult'>,
          { etag: etag(run.next.version) },
        ),
    },
  );
};
