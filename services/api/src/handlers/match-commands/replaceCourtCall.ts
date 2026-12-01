// PUT /courts/{c}/call: replace the court's on-deck match in one write (see matches/court-calls.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { callCourtMatch } from '../../matches/court-calls';
import { assertFixtureOpen } from '../../league/session';

export default defineHandler('replaceCourtCall', async (ctx) => {
  const input = body<Schema<'CourtCallRequest'>>(ctx);
  // Spec 05 decision 12a: a closed league session's fixtures cannot be called.
  await assertFixtureOpen(ctx, ctx.request.pathParams.tournamentId, input.matchId);
  return callCourtMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.courtId, input, 'replace');
});
