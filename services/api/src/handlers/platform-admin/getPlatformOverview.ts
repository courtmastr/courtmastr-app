// GET /admin/overview (platform:admin): counters taken from the same indexes the admin lists read (GSI2 ORGS, USERS and
// TSTATUS#<status>), so the dashboard tiles always equal the list totals below them (T-30). No stream consumer keeps the
// PLATFORM/COUNTERS item up to date, so it is not read here. Queries only, no Scan.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { gsiKeys } from '../../data/keys';
import { json } from '../../handler-support';

const TOURNAMENT_STATUSES: readonly Schema<'TournamentStatus'>[] = ['draft', 'registration', 'active', 'completed', 'cancelled'];
const DAY_MS = 24 * 60 * 60 * 1000;

export default defineHandler('getPlatformOverview', async (ctx) => {
  const { table, repos, clock } = ctx.deps;
  const countIndex = (pk: string): Promise<number> =>
    table
      .queryAll({ IndexName: 'GSI2', KeyConditionExpression: 'GSI2PK = :pk', ExpressionAttributeValues: { ':pk': pk } })
      .then((items) => items.length);
  const createdSince = new Date(clock.now().getTime() - 30 * DAY_MS).toISOString();
  const createdLast30d = (status: string): Promise<number> =>
    table
      .queryAll({
        IndexName: 'GSI2',
        KeyConditionExpression: 'GSI2PK = :pk',
        FilterExpression: 'createdAt >= :since',
        ExpressionAttributeValues: { ':pk': gsiKeys.tournamentStatusPartition(status), ':since': createdSince },
      })
      .then((items) => items.length);

  const [orgs, users, recent, active] = await Promise.all([
    countIndex('ORGS'),
    countIndex('USERS'),
    Promise.all(TOURNAMENT_STATUSES.map(createdLast30d)).then((counts) => counts.reduce((sum, n) => sum + n, 0)),
    repos.tournaments.listByStatus('active'),
  ]);
  const result: Schema<'PlatformOverview'> = {
    orgs,
    activeTournaments: active.length,
    users,
    tournamentsCreatedLast30d: recent,
    activeTournamentList: active.slice(0, 50).map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      status: t.status,
      startDate: t.startDate,
      endDate: t.endDate,
      ...(t.location ? { location: t.location } : {}),
    })),
  };
  return json(200, result);
});
