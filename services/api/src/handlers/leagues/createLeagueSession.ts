// POST /tournaments/{t}/league-sessions: a session and its hidden category in one write (spec 05). 409 NOT_A_LEAGUE.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { createSession } from '../../league/session';
import { loadTournament } from '../../matches/support';
import { sessionResponder } from '../../league/respond';

export default defineHandler('createLeagueSession', async (ctx) => {
  const tournament = await loadTournament(ctx, ctx.request.pathParams.tournamentId);
  const responder = sessionResponder(ctx, 201);
  await createSession(ctx, tournament, body<Schema<'LeagueSessionCreate'>>(ctx), responder.respond);
  return responder.response();
});
