// POST /matches/{m}/ready: see matches/queue.ts.
import { defineHandler } from '../../context';
import { markMatchReady } from '../../matches/queue';

export default defineHandler('markMatchReady', async (ctx) => markMatchReady(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId));
