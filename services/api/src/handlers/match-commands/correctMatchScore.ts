// POST /matches/{m}/corrections (COR-08): organizer-only score correction with downstream cascade.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { correctMatchScore } from '../../matches/corrections';

export default defineHandler('correctMatchScore', async (ctx) => correctMatchScore(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'ScoreCorrectionRequest'>>(ctx)));
