// POST /matches/{m}/announce: deprecated alias of Call to Court (see matches/court-calls.ts).
import { defineHandler } from '../../context';
import { announceMatch } from '../../matches/court-calls';

export default defineHandler('announceMatch', async (ctx) => announceMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId));
