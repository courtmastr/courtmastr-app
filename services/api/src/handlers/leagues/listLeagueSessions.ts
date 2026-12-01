// GET /tournaments/{t}/league-sessions: the sessions of a league by start time (spec 05).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { listSessions, sessionToApi } from '../../league/session';
import { loadTournament } from '../../matches/support';

export default defineHandler('listLeagueSessions', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const body: Schema<'LeagueSessionList'> = { items: (await listSessions(ctx, tournamentId)).map(sessionToApi) };
  return json(200, body);
});
