// GET /admin/overview (platform:admin): the PLATFORM/COUNTERS item (maintained with ADD by the stream consumer, E7;
// zeros until then) plus up to 50 active tournaments from GSI2 TSTATUS#active. No Scan.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export default defineHandler('getPlatformOverview', async (ctx) => {
  const [counters, active] = await Promise.all([ctx.deps.table.get(keys.platformCounters), ctx.deps.repos.tournaments.listByStatus('active')]);
  const result: Schema<'PlatformOverview'> = {
    orgs: count(counters?.orgs),
    activeTournaments: active.length,
    users: count(counters?.users),
    tournamentsCreatedLast30d: count(counters?.tournamentsCreatedLast30d),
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
