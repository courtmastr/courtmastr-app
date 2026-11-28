// GET /orgs/{orgId}/tournaments (AP2): the org's tournaments (archived ones left out), newest first by startDate or
// createdAt, optionally filtered by status.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { tournamentToApi } from '../../serializers';
import { offsetPage, requireOrgProfile } from '../../workspace/orgs';

export default defineHandler('listOrgTournaments', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  await requireOrgProfile(ctx, orgId);
  const status = queryString(ctx, 'status');
  const sortField = queryString(ctx, 'sort') === 'createdAt' ? 'createdAt' : 'startDate';
  const records = (await ctx.deps.repos.tournaments.listByOrg(orgId))
    .filter((t) => !t.archived && (status ? t.status === status : true))
    .sort((a, b) => (a[sortField] === b[sortField] ? a.id.localeCompare(b.id) : a[sortField] < b[sortField] ? 1 : -1));
  const page = offsetPage(records, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'TournamentPage'> = { items: page.items.map(tournamentToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
