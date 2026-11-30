// POST /courts/{c}/call: call a waiting match to the court as next up (see matches/court-calls.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { callCourtMatch } from '../../matches/court-calls';

export default defineHandler('callCourtMatch', async (ctx) =>
  callCourtMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.courtId, body<Schema<'CourtCallRequest'>>(ctx), 'call'),
);
