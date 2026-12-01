// DELETE /matches/{m}/schedule: removes one match's planned slot.
import { defineHandler } from '../../context';
import { unscheduleMatch } from '../../schedule/legacy';

export default defineHandler('unscheduleMatch', async (ctx) => unscheduleMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId));
