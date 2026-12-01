// POST .../league-sessions/{s}/lineup: lock the lineup in order (spec 05). If-Match is the session version.
// 409 NOT_PRESENT / DUPLICATE_PERSON {personIds}, 409 LINEUP_LOCKED.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { assertLeague, loadSession, lockLineup } from '../../league/session';
import { loadTournament } from '../../matches/support';
import { assertVersion } from '../../middleware/conditional';
import { sessionResponder } from '../../league/respond';

export default defineHandler('lockLeagueLineup', async (ctx) => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  assertLeague(tournament);
  const session = await loadSession(ctx, tournamentId, sessionId);
  assertVersion(ctx.ifMatch, session.ver, { current: session.ver });
  const responder = sessionResponder(ctx);
  await lockLineup(ctx, tournament, session, body<Schema<'LeagueLineupRequest'>>(ctx).personIds, responder.respond);
  return responder.response();
});
