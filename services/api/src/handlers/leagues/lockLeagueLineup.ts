// POST .../league-sessions/{s}/lineup: lock the lineup in order (spec 05). If-Match is the session version.
// 409 NOT_PRESENT / DUPLICATE_PERSON {personIds}, 409 LINEUP_LOCKED; on a re-lock 409 FIXTURE_STARTED {fixtureKeys}.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { assertLeague, loadSession, lockLineup } from '../../league/session';
import { loadTournament } from '../../matches/support';
import { assertVersion } from '../../middleware/conditional';
import { sessionResponder } from '../../league/respond';
import { loadRoster, sessionFixtures } from '../../league/standings';

export default defineHandler('lockLeagueLineup', async (ctx) => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  assertLeague(tournament);
  const session = await loadSession(ctx, tournamentId, sessionId);
  assertVersion(ctx.ifMatch, session.ver, { current: session.ver });
  // A re-lock (after an unlock) keeps the pairs of started fixtures, so it reads them first.
  const fixtures = session.state === 'open' && session.lineup ? await sessionFixtures(ctx, session, await loadRoster(ctx, tournamentId)) : [];
  const responder = sessionResponder(ctx);
  await lockLineup(ctx, tournament, session, body<Schema<'LeagueLineupRequest'>>(ctx).personIds, responder.respond, fixtures);
  return responder.response();
});
