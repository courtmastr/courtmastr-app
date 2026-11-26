// GET /public/players/{playerId}: display name, stats and recent tournaments (PROFILE, STATS and TSTAT only).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { getGlobalPlayer, getStatsItem, statsOf } from '../../workspace/global-players';
import { playerHistory } from '../../workspace/stats';

export default defineHandler('getPublicPlayer', async (ctx) => {
  const player = await getGlobalPlayer(ctx, ctx.request.pathParams.playerId);
  if (!player || player.identityStatus === 'merged' || !player.isActive) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  const [statsItem, history] = await Promise.all([getStatsItem(ctx, player.id), playerHistory(ctx, player.id)]);
  const recentTournaments = history.slice(0, 20).map((entry) => ({
    tournamentId: entry.tournamentId,
    tournamentName: entry.tournamentName,
    startDate: entry.startDate,
    categoryName: entry.categoryName,
    wins: entry.matches.filter((m) => m.result === 'win').length,
    losses: entry.matches.filter((m) => m.result !== 'win').length,
  }));
  return json(
    200,
    { id: player.id, displayName: `${player.firstName} ${player.lastName}`, isVerified: player.isVerified, stats: statsOf(statsItem), recentTournaments },
    { 'cache-control': 'public, max-age=300, stale-while-revalidate=60' },
  );
});
