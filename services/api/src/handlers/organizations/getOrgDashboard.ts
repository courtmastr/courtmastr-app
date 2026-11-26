// GET /orgs/{orgId}/dashboard: pending registrations and active tournaments across the org's (non-archived)
// tournaments, and the ten most recent activity entries.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { activityToApi } from '../../workspace/feeds';
import { requireOrgProfile } from '../../workspace/orgs';

export default defineHandler('getOrgDashboard', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  await requireOrgProfile(ctx, orgId);
  const tournaments = (await ctx.deps.repos.tournaments.listByOrg(orgId)).filter((t) => !t.archived);
  let pending = 0;
  const activities: Record<string, unknown>[] = [];
  for (const t of tournaments) {
    const [registrations, recent] = await Promise.all([
      ctx.deps.repos.registrations.list(t.id),
      ctx.deps.table.query({
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': keys.tournamentLogPartition(t.id), ':prefix': keys.activityPrefix },
        ScanIndexForward: false,
        Limit: 10,
      }),
    ]);
    pending += registrations.filter((r) => r.status === 'pending').length;
    activities.push(...recent.items);
  }
  const result: Schema<'OrgDashboard'> = {
    orgId,
    pendingRegistrations: pending,
    activeTournaments: tournaments.filter((t) => t.status === 'active').length,
    recentActivities: activities
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 10)
      .map(activityToApi),
  };
  return json(200, result);
});
