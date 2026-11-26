// POST /matches/{m}/announce: see matches/queue.ts.
import { defineHandler } from '../../context';
import { announceMatch } from '../../matches/queue';

export default defineHandler('announceMatch', async (ctx) => announceMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId));
