// PUT /tournaments/{tournamentId}/announcements/order: announcementIds must name every announcement exactly once;
// each item's order is rewritten conditioned on the version that was read.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { announcementToApi, listAnnouncementRecords } from '../../workspace/announcements';
import { reorder } from '../../workspace/common';

export default defineHandler('reorderAnnouncements', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const { announcementIds } = body<Schema<'AnnouncementOrder'>>(ctx);
  await loadTournament(ctx, tournamentId);
  const ordered = reorder(await listAnnouncementRecords(ctx, tournamentId), announcementIds, 'announcementIds');
  const now = ctx.now.toISOString();
  const tx = transaction(ctx.deps.table);
  const next = ordered.map((a, order) => {
    if (a.order !== order) {
      tx.update(
        keys.announcement(tournamentId, a.id),
        'SET #order = :order, updatedAt = :now, #ver = :next',
        { condition: '#ver = :read', names: { '#order': 'order', '#ver': 'ver' }, values: { ':order': order, ':now': now, ':next': a.ver + 1, ':read': a.ver } },
        () => errors.preconditionFailed('An announcement changed since it was read.'),
      );
      return { ...a, order, ver: a.ver + 1, updatedAt: now };
    }
    return a;
  });
  if (next.some((a, i) => a !== ordered[i])) await tx.commit();
  return json(200, next.map(announcementToApi));
});
