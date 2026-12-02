// GET /orgs/{orgId}/players (AP31): players registered in the org's tournaments (AP2, then the org player index),
// one entry per global identity (or per roster player without one), with how many of the org's tournaments it entered
// (a withdrawn or rejected registration lists the player but is not an entry). Names only: no contact data (SEC-09).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { searchText, withoutKeys } from '../../workspace/common';
import { keys } from '../../data/keys';
import type { GlobalPlayerRecord } from '../../workspace/global-players';
import { offsetPage, requireOrgProfile } from '../../workspace/orgs';
import { backfillOrgPlayerIndex, readOrgPlayerIndex, rosterEntries, type OrgPlayerIndexEntry } from '../../workspace/org-player-index';

export default defineHandler('listOrgPlayers', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  await requireOrgProfile(ctx, orgId);
  // The org's tournaments and its player index (one item per tournament) in two parallel queries. A tournament with
  // no index item yet (never rebuilt since the index shipped, or too large to store) is read live and backfilled.
  const [tournaments, index] = await Promise.all([ctx.deps.repos.tournaments.listByOrg(orgId), readOrgPlayerIndex(ctx.deps.table, orgId)]);
  const builtAt = new Date().toISOString();
  const rosters = await Promise.all(
    tournaments.map(async (t): Promise<readonly OrgPlayerIndexEntry[]> => {
      const indexed = index.get(t.id);
      if (indexed) return indexed;
      const [players, registrations] = await Promise.all([ctx.deps.repos.players.list(t.id), ctx.deps.repos.registrations.list(t.id)]);
      const entries = rosterEntries(players, registrations);
      await backfillOrgPlayerIndex(ctx.deps.table, orgId, t.id, entries, builtAt);
      return entries;
    }),
  );
  const byKey = new Map<string, Schema<'PlayerSummary'> & { globalPlayerId?: string; tournamentsEntered: number }>();
  for (const entries of rosters) {
    for (const e of entries) {
      const seen = byKey.get(e.k);
      if (seen) seen.tournamentsEntered += e.e;
      else byKey.set(e.k, { id: e.id, firstName: e.f, lastName: e.l, tournamentsEntered: e.e, ...(e.g ? { globalPlayerId: e.g } : {}) });
    }
  }
  const q = searchText(queryString(ctx, 'q') ?? '');
  const all = [...byKey.values()]
    .filter((p) => (q ? searchText(`${p.firstName} ${p.lastName}`).includes(q) : true))
    .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.id.localeCompare(b.id));
  const page = offsetPage(all, queryString(ctx, 'cursor'), pageLimit(ctx));
  // The page's global identities in BatchGet calls of 100, not one GetItem per player.
  const globalIds = [...new Set(page.items.flatMap((p) => (p.globalPlayerId ? [p.globalPlayerId] : [])))];
  const globals = new Map(
    (globalIds.length > 0 ? await ctx.deps.table.batchGet(globalIds.map((g) => keys.globalPlayer(g)), { consistent: true }) : [])
      .map((item) => withoutKeys(item) as unknown as GlobalPlayerRecord)
      .map((g) => [g.id, g]),
  );
  const items = page.items.map(({ globalPlayerId, ...summary }): Schema<'PlayerSummary'> => {
    const global = globalPlayerId ? globals.get(globalPlayerId) : undefined;
    return global ? { ...summary, firstName: global.firstName, lastName: global.lastName, identityStatus: global.identityStatus as Schema<'PlayerIdentityStatus'>, isVerified: global.isVerified } : summary;
  });
  const result: Schema<'PlayerSummaryPage'> = { items, nextCursor: page.nextCursor };
  return json(200, result);
});
