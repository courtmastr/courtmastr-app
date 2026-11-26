// PATCH /tournaments/{tournamentId}/announcements/{announcementId}: text and isActive only (closed body).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { announcementNotFound, announcementToApi, getAnnouncement, type AnnouncementRecord } from '../../workspace/announcements';
import { allowListed, cleanText, mutateItem } from '../../workspace/common';

export default defineHandler('updateAnnouncement', async (ctx) => {
  const { tournamentId, announcementId } = ctx.request.pathParams;
  const changes: Record<string, unknown> = allowListed(body<Schema<'AnnouncementUpdate'>>(ctx), ['text', 'isActive'] as const);
  if (typeof changes.text === 'string') {
    changes.text = cleanText(changes.text, 500);
    if (!changes.text) throw errors.unprocessable('EMPTY_TEXT', 'The announcement text is empty.');
  }
  const { response } = await mutateItem<AnnouncementRecord>(ctx, {
    key: keys.announcement(tournamentId, announcementId),
    load: () => getAnnouncement(ctx, tournamentId, announcementId),
    notFound: announcementNotFound,
    build: () => ({ changes, respond: (next) => json(200, announcementToApi(next)) }),
  });
  return response;
});
