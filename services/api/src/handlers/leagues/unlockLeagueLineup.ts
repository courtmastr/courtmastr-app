// DELETE .../league-sessions/{s}/lineup: re-lock, step one (spec 05 5c). The session opens again and keeps its lineup
// until the next lock. 409 FIXTURES_IN_PLAY while a fixture is called, on court or in progress. If-Match is the session version.
import { defineHandler } from '../../context';
import { assertLeague, loadSession, unlockLineup } from '../../league/session';
import { sessionResponder } from '../../league/respond';
import { loadRoster, sessionFixtures } from '../../league/standings';
import { loadTournament } from '../../matches/support';
import { assertVersion } from '../../middleware/conditional';

export default defineHandler('unlockLeagueLineup', async (ctx) => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  assertLeague(tournament);
  const session = await loadSession(ctx, tournamentId, sessionId);
  assertVersion(ctx.ifMatch, session.ver, { current: session.ver });
  const fixtures = await sessionFixtures(ctx, session, await loadRoster(ctx, tournamentId));
  const responder = sessionResponder(ctx);
  await unlockLineup(ctx, session, fixtures.map((f) => f.match), responder.respond);
  return responder.response();
});
