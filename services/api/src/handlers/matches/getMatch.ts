import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { matchToApi } from '../../matches/match-state';
import { loadMatchState } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { matchParticipantNames } from '../../workspace/stats';

export default defineHandler('getMatch', async (ctx) => {
  const { tournamentId, matchId } = ctx.request.pathParams;
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId);
  // No 304: ledger plan copies change the match without bumping `ver` (the If-Match version), so ver alone cannot say
  // the body is unchanged.
  return json(200, matchToApi(ms, { names: await matchParticipantNames(ctx, tournamentId, [ms]) }), { etag: etag(ms.ver) });
});
