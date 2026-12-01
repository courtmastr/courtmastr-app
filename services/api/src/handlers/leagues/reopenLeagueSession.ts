// POST .../league-sessions/{s}/reopen: reopen a closed session with a reason; earlier snapshots stay (spec 05).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { loadSession, reopenSession } from '../../league/session';
import { sessionResponder } from '../../league/respond';

export default defineHandler('reopenLeagueSession', async (ctx) => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  const session = await loadSession(ctx, tournamentId, sessionId);
  const responder = sessionResponder(ctx);
  await reopenSession(ctx, session, body<Schema<'LeagueReopenRequest'>>(ctx).reason, responder.respond);
  return responder.response();
});
