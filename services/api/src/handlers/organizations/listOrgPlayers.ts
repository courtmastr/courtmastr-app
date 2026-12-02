// GET /orgs/{orgId}/players (AP31): players registered in the org's tournaments (AP2, then each tournament's
// registrations and roster), one entry per global identity (or per roster player without one), with how many of the
// org's tournaments it entered (a withdrawn or rejected registration lists the player but is not an entry). Names only:
// no contact data (SEC-09).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { searchText, withoutKeys } from '../../workspace/common';
import { keys } from '../../data/keys';
import type { GlobalPlayerRecord } from '../../workspace/global-players';
import { offsetPage, requireOrgProfile } from '../../workspace/orgs';

const NOT_ENTERED = new Set(['withdrawn', 'rejected']);
const playersOf = (regs: readonly { playerId?: string | null; partnerPlayerId?: string | null }[]): Set<string> =>
  new Set(regs.flatMap((r) => [r.playerId, r.partnerPlayerId].filter((p): p is string => Boolean(p))));

export default defineHandler('listOrgPlayers', async (ctx) => {
  const { orgId } = ctx.request.pathParams;
  await requireOrgProfile(ctx, orgId);
  const tournaments = await ctx.deps.repos.tournaments.listByOrg(orgId);
  const byKey = new Map<string, Schema<'PlayerSummary'> & { globalPlayerId?: string; tournamentsEntered: number }>();
  // Every roster is read in parallel: one request per list page, not one per tournament in turn.
  const rosters = await Promise.all(tournaments.map((t) => Promise.all([ctx.deps.repos.players.list(t.id), ctx.deps.repos.registrations.list(t.id)])));
  for (const [players, registrations] of rosters) {
    const registered = playersOf(registrations);
    const entered = playersOf(registrations.filter((r) => !NOT_ENTERED.has(r.status)));
    for (const p of players) {
      if (!registered.has(p.id)) continue;
      const key = p.globalPlayerId ? `G#${p.globalPlayerId}` : `T#${p.id}`;
      const count = entered.has(p.id) ? 1 : 0;
      const seen = byKey.get(key);
      if (seen) seen.tournamentsEntered += count;
      else byKey.set(key, { id: p.globalPlayerId ?? p.id, firstName: p.firstName, lastName: p.lastName, tournamentsEntered: count, ...(p.globalPlayerId ? { globalPlayerId: p.globalPlayerId } : {}) });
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
