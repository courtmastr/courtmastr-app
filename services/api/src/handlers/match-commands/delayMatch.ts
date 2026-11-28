// POST /matches/{m}/delay: back of the queue, court released, planned times shifted (matches/queue.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { delayMatch } from '../../matches/queue';

export default defineHandler('delayMatch', async (ctx) => delayMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'MatchDelayRequest'>>(ctx)));
