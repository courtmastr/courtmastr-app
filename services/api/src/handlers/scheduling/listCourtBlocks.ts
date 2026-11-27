// GET /tournaments/{t}/court-blocks (ARCH-10): coarse court blocks from the published schedule, for a facility
// calendar to hold its courts during the event.
import { defineHandler } from '../../context';
import { listCourtBlocks } from '../../matches/schedule';

export default defineHandler('listCourtBlocks', async (ctx) => {
  const { padMinutes, mergeGapMinutes } = ctx.request.query;
  return listCourtBlocks(ctx, ctx.request.pathParams.tournamentId, {
    padMinutes: typeof padMinutes === 'number' ? padMinutes : 15,
    mergeGapMinutes: typeof mergeGapMinutes === 'number' ? mergeGapMinutes : 60,
  });
});
