import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryList, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { offsetPage } from '../../views/workspace';
import { todayKey } from '../../workspace/common';
import { checkInsOfDay, registrationView } from '../../workspace/registrations';

export default defineHandler('listRegistrations', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const categoryId = queryString(ctx, 'categoryId');
  const statuses = queryList(ctx, 'status');
  const all = categoryId ? await ctx.deps.repos.registrations.listByCategory(tournamentId, categoryId) : await ctx.deps.repos.registrations.list(tournamentId);
  const filtered = all.filter((r) => (statuses && statuses.length > 0 ? statuses.includes(r.status) : true)).sort((a, b) => a.registeredAt.localeCompare(b.registeredAt) || a.id.localeCompare(b.id));
  const page = offsetPage(filtered, queryString(ctx, 'cursor'), pageLimit(ctx));
  // Fold in today's check-in, as getRegistration does: the match desk reads check-in state from this list.
  const checkIns = page.items.length > 0 ? await checkInsOfDay(ctx, tournamentId, await todayKey(ctx, tournament)) : new Map();
  const result: Schema<'RegistrationPage'> = {
    items: page.items.map((r) => registrationView(r, checkIns.get(r.id) ?? null)),
    nextCursor: page.nextCursor,
  };
  return json(200, result);
});
