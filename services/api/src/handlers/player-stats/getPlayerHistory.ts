// GET /players/{playerId}/history: per-tournament, per-category match history from the TSTAT contributions.
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { offsetPage } from '../../views/workspace';
import { requireGlobalPlayer } from '../../workspace/global-players';
import { playerHistory } from '../../workspace/stats';

export default defineHandler('getPlayerHistory', async (ctx) => {
  const player = await requireGlobalPlayer(ctx, ctx.request.pathParams.playerId);
  return json(200, offsetPage(await playerHistory(ctx, player.id), queryString(ctx, 'cursor'), pageLimit(ctx)));
});
