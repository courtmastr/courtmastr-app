// GET /tournaments/{t}/league-standings[?sessionId=]: one session or the season, computed on read (spec 05).
import { defineHandler } from '../../context';
import { json, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { listSessions } from '../../league/session';
import { loadRoster, standingsOf } from '../../league/standings';
import { loadTournament } from '../../matches/support';

export default defineHandler('getLeagueStandings', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const sessionId = queryString(ctx, 'sessionId');
  const [sessions, roster] = await Promise.all([listSessions(ctx, tournamentId), loadRoster(ctx, tournamentId)]);
  if (sessionId && !sessions.some((s) => s.id === sessionId)) throw errors.notFound('SESSION_NOT_FOUND', 'League session not found.');
  return json(200, await standingsOf(ctx, sessions, sessionId, roster));
});
