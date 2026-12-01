// POST .../league-sessions/{s}/close: close with the counter the caller read; the standings snapshot is stored in the
// same write (spec 05). 409 STALE_COUNTER {counter}, 409 ALREADY_CLOSED, 409 FIXTURES_IN_PLAY {matchIds}.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { closeSession, loadSession } from '../../league/session';
import { liveStandings, loadRoster, sessionFixtures } from '../../league/standings';
import { sessionResponder } from '../../league/respond';

export default defineHandler('closeLeagueSession', async (ctx) => {
  const { tournamentId, sessionId } = ctx.request.pathParams;
  const { expectedCounter } = body<Schema<'LeagueCloseRequest'>>(ctx);
  const session = await loadSession(ctx, tournamentId, sessionId);
  // The fixtures are read after the session: a result that lands in between moves the counter, and the close's
  // condition (counter = expected) then refuses it.
  const fixtures = session.state === 'locked' && session.counter === expectedCounter ? await sessionFixtures(ctx, session, await loadRoster(ctx, tournamentId)) : [];
  const responder = sessionResponder(ctx);
  await closeSession(ctx, session, expectedCounter, liveStandings(session, fixtures), responder.respond, fixtures.map((f) => f.match));
  return responder.response();
});
