// GET /tournaments/{t}/leaderboard: the standings of every category (or one), from one read of the sources.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, queryString } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { loadStandingsSources, standingsDocument } from '../../matches/standings';
import { loadCategory, loadTournament } from '../../matches/support';

export default defineHandler('getLeaderboard', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const categoryId = queryString(ctx, 'categoryId');
  const categories = categoryId ? [await loadCategory(ctx, tournamentId, categoryId)] : (await ctx.deps.repos.categories.list(tournamentId)).sort((a, b) => a.name.localeCompare(b.name));
  const sources = await loadStandingsSources(ctx, tournamentId);
  const computedAt = ctx.now.toISOString();
  const docs = categories.map((c) => standingsDocument(tournament, c, sources, {}, computedAt));
  const body: Schema<'Leaderboard'> = { tournamentId, categories: docs.map((d) => d.body), computedAt };
  return json(200, body, { etag: etag(docs.reduce((sum, d) => sum + d.version, 0)) });
});
