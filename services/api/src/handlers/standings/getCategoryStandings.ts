// GET /categories/{c}/standings: computed on read from the category's MatchState items (matches/standings.ts).
import { defineHandler } from '../../context';
import { json, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { loadStandingsSources, standingsDocument } from '../../matches/standings';
import { loadCategory, loadTournament } from '../../matches/support';

export default defineHandler('getCategoryStandings', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const category = await loadCategory(ctx, tournamentId, categoryId);
  const levelId = queryString(ctx, 'levelId');
  if (levelId && !(await ctx.deps.repos.levels.get(tournamentId, categoryId, levelId))) throw errors.notFound('LEVEL_NOT_FOUND', 'Level not found.');
  const phase = queryString(ctx, 'phase');
  const { body, version } = standingsDocument(
    tournament,
    category,
    await loadStandingsSources(ctx, tournamentId),
    { levelId, phase: phase === 'pool' || phase === 'elimination' ? phase : undefined, rankingPreset: queryString(ctx, 'rankingPreset') },
    ctx.now.toISOString(),
  );
  return json(200, body, { etag: etag(version) });
});
