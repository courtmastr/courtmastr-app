// GET /tournaments/{tournamentId}/displays (organizers): the tournament's venue displays and how many more it may
// create. The key hash never leaves the server.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { displayLimit, loadOrgEntitled, type Entitled } from '../../realtime/entitlements';
import { displayToApi, listDisplayRecords } from '../../workspace/displays';

export default defineHandler('listDisplays', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const tournament = await ctx.deps.repos.tournaments.get(tournamentId, { consistent: true });
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  const displays = await listDisplayRecords(ctx.deps.table, tournamentId);
  const result: Schema<'DisplayList'> = {
    items: displays.map(displayToApi),
    activeCount: displays.filter((d) => !d.revokedAt).length,
    freeLimit: displayLimit(tournament as Entitled, await loadOrgEntitled(ctx.deps, tournament.orgId)),
  };
  return json(200, result);
});
