// GET /matches/{m}/corrections (organizer-only, SEC-15).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { listCorrections } from '../../matches/corrections';
import { loadMatchState } from '../../matches/support';
import { offsetPage } from '../../views/workspace';

export default defineHandler('listMatchCorrections', async (ctx) => {
  const { tournamentId, matchId } = ctx.request.pathParams;
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId);
  const corrections = await listCorrections(ctx.deps.table, tournamentId, ms.scope, matchId);
  const page = offsetPage(corrections, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'ScoreCorrectionPage'> = { items: page.items, nextCursor: page.nextCursor };
  return json(200, result);
});
