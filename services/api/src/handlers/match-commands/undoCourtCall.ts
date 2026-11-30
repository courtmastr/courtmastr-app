// DELETE /courts/{c}/call?matchId=: undo the call (see matches/court-calls.ts).
import { defineHandler } from '../../context';
import { queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { undoCourtCall } from '../../matches/court-calls';

export default defineHandler('undoCourtCall', async (ctx) => {
  const matchId = queryString(ctx, 'matchId');
  if (!matchId) throw errors.unprocessable('MATCH_ID_REQUIRED', 'matchId is required.');
  return undoCourtCall(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.courtId, matchId);
});
