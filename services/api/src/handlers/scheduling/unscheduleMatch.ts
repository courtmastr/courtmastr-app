// DELETE /matches/{m}/schedule: removes one match's planned slot.
import { defineHandler } from '../../context';
import { unscheduleMatch } from '../../matches/schedule';

export default defineHandler('unscheduleMatch', async (ctx) => unscheduleMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId));
