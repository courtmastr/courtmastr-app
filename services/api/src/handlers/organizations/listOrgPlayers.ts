// GET /orgs/{orgId}/players (AP31): players registered in the org's tournaments (AP2, then the org player index),
// one entry per global identity (or per roster player without one), with how many of the org's tournaments it entered
// (a withdrawn or rejected registration lists the player but is not an entry). Names only: no contact data (SEC-09).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { searchText } from '../../workspace/common';
import { offsetPage, requireOrgProfile } from '../../workspace/orgs';
import { byPlayerName, mergeRosters, readOrgRosters, withGlobalNames, type RosterPlayer } from '../../workspace/org-player-index';

export default defineHandler('listOrgPlayers', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  // The org check runs alongside the roster reads: one round trip fewer, and a missing org still answers 404.
  const [, rosters] = await Promise.all([requireOrgProfile(ctx, orgId), readOrgRosters(ctx.deps, orgId, ctx.deps.clock.now().toISOString())]);
  const byKey = new Map<string, RosterPlayer>();
  mergeRosters(byKey, rosters);
  const q = searchText(queryString(ctx, 'q') ?? '');
  const all = [...byKey.values()].filter((p) => (q ? searchText(`${p.firstName} ${p.lastName}`).includes(q) : true)).sort(byPlayerName);
  const page = offsetPage(all, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'PlayerSummaryPage'> = { items: await withGlobalNames(ctx.deps.table, page.items), nextCursor: page.nextCursor };
  return json(200, result);
});
