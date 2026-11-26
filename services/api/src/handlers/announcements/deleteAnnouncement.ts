// DELETE /tournaments/{tournamentId}/announcements/{announcementId}.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { announcementNotFound } from '../../workspace/announcements';

export default defineHandler('deleteAnnouncement', async (ctx) => {
  const { tournamentId, announcementId } = ctx.request.pathParams;
  await transaction(ctx.deps.table).delete(keys.announcement(tournamentId, announcementId), { condition: 'attribute_exists(PK)' }, announcementNotFound).commit();
  return json(204, undefined);
});
