// GET /tournaments/{t}/venue-days/{day}: the venue-day ledger as one tournament sees it (spec 03 section 4.1).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { loadLedger } from '../../schedule/ledger-store';
import { venueDayContext, venueDayView } from '../../schedule/venue-day';

export default defineHandler('getTournamentVenueDay', async (ctx) => {
  const { tournamentId, day } = ctx.request.pathParams;
  const context = await venueDayContext(ctx, tournamentId, day);
  const { ledger, holders } = await loadLedger(ctx.deps.table, context.venueId, day);
  return json(200, await venueDayView(ctx, context, ledger, undefined, holders), { etag: etag(ledger.version) });
});
