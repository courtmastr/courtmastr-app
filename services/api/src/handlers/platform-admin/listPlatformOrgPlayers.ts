// GET /admin/org-players (platform:admin): every org's player list merged into one response, each player tagged with
// the orgs it entered, for the super admin players page. The orgs (GSI2 ORGS) are read ORG_ROSTER_CONCURRENCY at a time
// from the org player index, so the page is one request instead of one per org. An org that fails is reported in
// failedOrgIds and left out, so one bad org never blanks the list. Names only: no contact data (SEC-09).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { byPlayerName, mergeRosters, readOrgRosters, withGlobalNames, type RosterPlayer } from '../../workspace/org-player-index';

/** Orgs read at once; each is two queries (tournaments and index) plus live reads for unindexed tournaments. */
export const ORG_ROSTER_CONCURRENCY = 8;

export default defineHandler('listPlatformOrgPlayers', async (ctx) => {
  const orgItems = await ctx.deps.table.queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': 'ORGS' },
  });
  const orgIds = orgItems.map((o) => String(o.id));
  const builtAt = ctx.deps.clock.now().toISOString();
  const byKey = new Map<string, RosterPlayer>();
  const orgsByKey = new Map<string, string[]>();
  const failedOrgIds: string[] = [];
  const queue = [...orgIds];
  const worker = async (): Promise<void> => {
    for (let orgId = queue.shift(); orgId !== undefined; orgId = queue.shift()) {
      try {
        const rosters = await readOrgRosters(ctx.deps, orgId, builtAt);
        for (const key of mergeRosters(byKey, rosters)) orgsByKey.set(key, [...(orgsByKey.get(key) ?? []), orgId]);
      } catch (err) {
        failedOrgIds.push(orgId);
        ctx.logger.warn('org players read failed', { orgId, error: err instanceof Error ? err.message : String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ORG_ROSTER_CONCURRENCY, orgIds.length) }, worker));
  const keyed = [...byKey.entries()].sort(([, a], [, b]) => byPlayerName(a, b));
  const players = await withGlobalNames(ctx.deps.table, keyed.map(([, p]) => p));
  const result: Schema<'PlatformOrgPlayerList'> = {
    items: players.map((player, i) => ({ player, orgIds: orgsByKey.get(keyed[i][0]) ?? [] })),
    failedOrgIds,
  };
  return json(200, result);
});
