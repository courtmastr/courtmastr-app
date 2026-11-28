// GET /players: the global directory for org staff. `q` reads the GSI3 directory, whose INCLUDE projection holds
// names and identity flags only, so no contact data can come back (SEC-09). `email` resolves the EMAIL# claim.
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { isAnyOrgStaff } from '../../workspace/access';
import { getGlobalPlayer, playerIdByEmail, searchDirectory, summaryToApi } from '../../workspace/global-players';

export default defineHandler('searchPlayers', async (ctx) => {
  if (!(await isAnyOrgStaff(ctx))) throw errors.forbidden();
  const email = queryString(ctx, 'email');
  const q = queryString(ctx, 'q');
  if (email) {
    const playerId = await playerIdByEmail(ctx, email);
    const player = playerId ? await getGlobalPlayer(ctx, playerId) : null;
    return json(200, { items: player ? [summaryToApi(player as unknown as Record<string, unknown>)] : [], nextCursor: null });
  }
  if (!q) throw errors.badRequest('QUERY_REQUIRED', 'Pass q (a name prefix) or email.', [{ pointer: 'q', code: 'required' }]);
  const page = await searchDirectory(ctx, q, pageLimit(ctx), queryString(ctx, 'cursor'));
  const words = q.trim().toLowerCase().split(/\s+/).slice(1);
  const items = page.items.filter((item) => words.every((w) => String(item.firstName ?? '').toLowerCase().startsWith(w)));
  return json(200, { items: items.map(summaryToApi), nextCursor: page.nextCursor });
});
