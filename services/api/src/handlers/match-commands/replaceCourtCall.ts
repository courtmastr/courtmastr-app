// PUT /courts/{c}/call: replace the court's on-deck match in one write (see matches/court-calls.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { callCourtMatch } from '../../matches/court-calls';

export default defineHandler('replaceCourtCall', async (ctx) =>
  callCourtMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.courtId, body<Schema<'CourtCallRequest'>>(ctx), 'replace'),
);
