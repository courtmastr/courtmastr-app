// POST /matches/{m}/corrections: organizer correction of an official result, as a new result revision (spec 04).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { correctMatchResult } from '../../matches/corrections';

export default defineHandler('correctMatchResult', async (ctx) => correctMatchResult(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'ResultCorrectionRequest'>>(ctx)));
