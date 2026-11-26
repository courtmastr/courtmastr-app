// GET /players/{playerId}: the public-safe global identity with stats (never contact data, SEC-09).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { getStatsItem, globalPlayerToApi, requireGlobalPlayer } from '../../workspace/global-players';

export default defineHandler('getPlayer', async (ctx) => {
  const player = await requireGlobalPlayer(ctx, ctx.request.pathParams.playerId);
  return json(200, globalPlayerToApi(player, await getStatsItem(ctx, player.id)), { etag: etag(player.ver) });
});
