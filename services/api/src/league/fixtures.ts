// League fixtures (spec 05): per fixture, two doubles registrations (the pairs, source `league_fixture`, approved)
// and one two-entry stage named `fx-<key>`. Idempotent: registrations that exist are kept, and the stage is found by
// name. publishLeagueFixtures (5a-2) creates them and plans them on the session day through the venue-day ledger.
import type { Schema } from '@courtmastr/api-types';
import { rotatingDoublesFixtures } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { RegistrationRecord } from '../data/repositories';
import { body, callerActorId, json } from '../handler-support';
import { ApiError } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { addFixtureStage } from '../matches/bracket-service';
import { loadTournament } from '../matches/support';
import { etag } from '../middleware/conditional';
import { runLedgerCommand } from '../schedule/commands';
import { generateChange, planVenueDay, type Unscheduled } from '../schedule/generate';
import { venueDayView } from '../schedule/venue-day';
import { assertLeague, loadSession, sessionError, type LeagueSessionRecord } from './session';
import { loadRoster, type Roster } from './standings';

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
      return generateChange(ctx, input, plan, {
        action: 'league.fixtures_published',
        entityId: session.id,
        description: `Fixtures of ${session.name} published: ${plan.result.assignments.length} planned, ${plan.unscheduled.length} unscheduled.`,
        metadata: { sessionId: session.id, fixtures: created.matchIds.size, planned: plan.result.assignments.length, unscheduled: plan.unscheduled.length },
      });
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
