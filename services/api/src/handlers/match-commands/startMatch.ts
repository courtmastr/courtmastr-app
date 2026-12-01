// POST /matches/{m}/start: -> in_progress, claiming the named court when the match has none yet.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { startMatch } from '../../matches/commands';
import { matchTarget } from '../../matches/http';
import { assertFixtureOpen } from '../../league/session';

export default defineHandler('startMatch', async (ctx) => {
  // Spec 05 decision 12a: a closed league session's fixtures cannot be started.
  await assertFixtureOpen(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId);
  return startMatch(ctx, matchTarget(ctx), body<Schema<'StartMatchRequest'>>(ctx));
});
