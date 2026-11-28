// POST /tournaments/{tournamentId}/public-snapshot: records the publish on META (version + 1) with a snapshot_publish
// audit entry and asks the projector (E7) to rebuild the public read models. The API never writes public files
// (SEC-11); the URL is where CloudFront serves the snapshot.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { tournamentAudit } from '../../workspace/common';
import { mutateTournament } from '../../workspace/tournaments';

export default defineHandler('publishPublicSnapshot', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const requestedBy = callerUserId(ctx);
  const { response } = await mutateTournament(ctx, tournamentId, async (t) => {
    const pushedAt = ctx.now.toISOString();
    const version = (t.publicSnapshot?.version ?? 0) + 1;
    const url = `${ctx.deps.config.publicBaseUrl}/t/${t.slug}/snapshot.json`;
    await ctx.deps.snapshots.requestPublish({ tournamentId, slug: t.slug, requestedBy, requestedAt: pushedAt, version });
    const result: Schema<'SnapshotPublishResult'> = { url, pushedAt, etag: `"${version}"` };
    return {
      changes: { publicSnapshot: { pushedAt, pushedBy: requestedBy, storageUrl: url, version } },
      decorate: (tx) =>
        tx.put(tournamentAudit(ctx, tournamentId, { action: 'snapshot_publish', entityType: 'snapshot', entityId: tournamentId, description: `Published public snapshot v${version}`, metadata: { version } })),
      respond: () => json(200, result),
    };
  });
  return response;
});
