// GET /players/{playerId}/stats: STATS as recomputed from the per-tournament contributions (COR-12).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { getStatsItem, requireGlobalPlayer, statsOf } from '../../workspace/global-players';

export default defineHandler('getPlayerStats', async (ctx) => {
  const player = await requireGlobalPlayer(ctx, ctx.request.pathParams.playerId);
  const item = await getStatsItem(ctx, player.id);
  return json(200, { playerId: player.id, stats: statsOf(item), ...(typeof item?.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}) });
});
