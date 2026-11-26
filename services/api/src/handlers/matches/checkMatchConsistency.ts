// POST /matches/consistency-check?repair=: MatchState vs bracket vs court claims (matches/consistency.ts).
import { defineHandler } from '../../context';
import { queryFlag } from '../../handler-support';
import { checkMatchConsistency } from '../../matches/consistency';

export default defineHandler('checkMatchConsistency', async (ctx) => checkMatchConsistency(ctx, ctx.request.pathParams.tournamentId, queryFlag(ctx, 'repair')));
