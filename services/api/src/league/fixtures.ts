// League fixtures without the ledger (spec 05, 5a-1): per fixture, two doubles registrations (the pairs, source
// `league_fixture`, approved) and one two-entry stage named `fx-<key>`. Idempotent: registrations that exist are
// kept, and the stage is found by name. 5a-2 moves this into publishLeagueFixtures, which also places the slots.
import { rotatingDoublesFixtures } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { RegistrationRecord } from '../data/repositories';
import { callerActorId } from '../handler-support';
import { ApiError } from '../http/problem';
import { addFixtureStage } from '../matches/bracket-service';
import { sessionError, type LeagueSessionRecord } from './session';
import type { Roster } from './standings';

/** `<session>-G<g>-R<r>`: the API Id pattern has no `#` (decision 6). */
export const fixtureKeyOf = (sessionId: string, group: number, round: number): string => `${sessionId}-G${group}-R${round}`;

const ensureRegistration = async (ctx: RequestContext, session: LeagueSessionRecord, id: string, pair: readonly [string, string], roster: Roster): Promise<void> => {
  const now = ctx.now.toISOString();
  const [playerId, partnerPlayerId] = pair.map((personId) => roster.playerOfPerson.get(personId) ?? personId);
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
    matchIds.set(key, matchId);
  }
  return { matchIds, incomplete };
};
