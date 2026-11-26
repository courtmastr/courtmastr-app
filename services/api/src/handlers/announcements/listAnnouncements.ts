// GET /tournaments/{tournamentId}/announcements (staff view, active and inactive), in display order.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { announcementToApi, listAnnouncementRecords } from '../../workspace/announcements';
import { offsetPage } from '../../workspace/orgs';

export default defineHandler('listAnnouncements', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const page = offsetPage(await listAnnouncementRecords(ctx, tournamentId), queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'AnnouncementPage'> = { items: page.items.map(announcementToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
