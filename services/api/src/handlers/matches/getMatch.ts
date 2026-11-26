import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { matchToApi } from '../../matches/match-state';
import { loadMatchState } from '../../matches/support';
import { etag, notModified } from '../../middleware/conditional';

export default defineHandler('getMatch', async (ctx) => {
  const { tournamentId, matchId } = ctx.request.pathParams;
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId);
  if (notModified(ctx.request, ms.ver)) return { status: 304, headers: { etag: etag(ms.ver) } };
  return json(200, matchToApi(ms), { etag: etag(ms.ver) });
});
