// GET /me/registrations: registrations of the roster entries linked to the caller (USER#u/TPLAYER# links, then the
// AP7 RegLink index), newest first.
import { defineHandler } from '../../context';
import { gsiKeys, keys } from '../../data/keys';
import type { RegistrationRecord } from '../../data/repositories';
import { callerUserId, json, pageLimit, queryString } from '../../handler-support';
import { offsetPage } from '../../views/workspace';
import { registrationView } from '../../workspace/registrations';

export default defineHandler('listMyRegistrations', async (ctx) => {
  const userId = callerUserId(ctx);
  const links = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': keys.userTournamentPlayerPrefix },
    ConsistentRead: true,
  });
  const found = new Map<string, RegistrationRecord>();
  for (const link of links) {
    const refs = await ctx.deps.table.queryAll({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `PLAYER#${String(link.playerId)}`, ':prefix': 'REG#' },
    });
    for (const ref of refs) {
      if (ref.tournamentId !== link.tournamentId) continue;
      const reg = await ctx.deps.repos.registrations.get(String(ref.tournamentId), String(ref.registrationId));
      if (reg) found.set(`${reg.tournamentId}/${reg.id}`, reg);
    }
  }
  const all = [...found.values()].sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
  const page = offsetPage(all, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items.map((r) => registrationView(r, null)), nextCursor: page.nextCursor });
});
