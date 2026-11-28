// POST /tournaments/{tournamentId}/announcements: appended at the end of the order; an active one also writes an
// `announcement` activity entry in the same transaction.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { activityItem, actorOf, loadTournament } from '../../matches/support';
import { announcementToApi, listAnnouncementRecords, type AnnouncementRecord } from '../../workspace/announcements';
import { cleanText } from '../../workspace/common';

const MAX_ANNOUNCEMENTS = 100;

export default defineHandler('createAnnouncement', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'AnnouncementInput'>>(ctx);
  await loadTournament(ctx, tournamentId);
  const existing = await listAnnouncementRecords(ctx, tournamentId);
  if (existing.length >= MAX_ANNOUNCEMENTS) throw errors.conflict('TOO_MANY_ANNOUNCEMENTS', `A tournament has at most ${MAX_ANNOUNCEMENTS} announcements.`);
  const text = cleanText(input.text, 500);
  if (!text) throw errors.unprocessable('EMPTY_TEXT', 'The announcement text is empty.');
  const now = ctx.now.toISOString();
  const record: AnnouncementRecord = {
    id: ctx.deps.ids.next(),
    tournamentId,
    text,
    order: existing.reduce((max, a) => Math.max(max, a.order + 1), 0),
    isActive: input.isActive ?? true,
    createdBy: actorOf(ctx).actorId,
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, announcementToApi(record));
  const tx = transaction(ctx.deps.table).put({ ...keys.announcement(tournamentId, record.id), type: 'Announcement', ...record }, { condition: 'attribute_not_exists(PK)' });
  if (record.isActive) tx.put(activityItem(ctx, tournamentId, 'announcement', text, record.id));
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});
