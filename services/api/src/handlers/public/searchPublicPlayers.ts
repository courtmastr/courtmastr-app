// GET /public/players: name-prefix search over the GSI3 directory only. The INCLUDE projection holds names and
// identity flags, so no contact data can leave (SEC-09); email search is not offered publicly.
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { searchDirectory } from '../../workspace/global-players';

export default defineHandler('searchPublicPlayers', async (ctx) => {
  const q = queryString(ctx, 'q') ?? '';
  const page = await searchDirectory(ctx, q, pageLimit(ctx), queryString(ctx, 'cursor'));
  const words = q.trim().toLowerCase().split(/\s+/).slice(1);
  const items = page.items
    .filter((item) => item.identityStatus !== 'merged' && words.every((w) => String(item.firstName ?? '').toLowerCase().startsWith(w)))
    .map((item) => ({
      id: String(item.PK).slice('GPLAYER#'.length),
      displayName: `${String(item.firstName ?? '')} ${String(item.lastName ?? '')}`.trim(),
      ...(typeof item.isVerified === 'boolean' ? { isVerified: item.isVerified } : {}),
    }));
  return json(200, { items, nextCursor: page.nextCursor }, { 'cache-control': 'public, max-age=60, stale-while-revalidate=60' });
});
