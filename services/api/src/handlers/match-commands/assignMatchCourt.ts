// PUT /matches/{m}/court-assignment: conditional court claim (409 COURT_BUSY / PLAYER_BUSY).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { assignMatchCourt } from '../../matches/courts';
import { assertFixtureOpen } from '../../league/session';

export default defineHandler('assignMatchCourt', async (ctx) => {
  // Spec 05 decision 12a: a closed league session's fixtures cannot be placed.
  await assertFixtureOpen(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId);
  return assignMatchCourt(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'CourtAssignmentRequest'>>(ctx));
});
