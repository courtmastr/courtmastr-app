// DELETE /tournaments/{tournamentId}: archive (soft delete). The slug claim stays, so the public URL cannot be
// re-claimed by someone else; a LIVE tournament cannot be archived.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { assertFloorClear } from '../../matches/consistency';
import { mutateTournament, tournamentAudit } from '../../workspace/tournaments';

export default defineHandler('deleteTournament', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const current = await ctx.deps.repos.tournaments.get(tournamentId, {
    consistent: true,
  });
  if (!current) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  if (current.archived) return json(204, undefined);
  await assertFloorClear(ctx, tournamentId);
  const { response } = await mutateTournament(ctx, tournamentId, (t) => {
    if (t.state === 'LIVE') throw errors.conflict('TOURNAMENT_LIVE', 'A live tournament cannot be archived; complete it first.');
    return {
      changes: { archived: true, archivedAt: ctx.now.toISOString() },
      decorate: (tx) =>
        tx.put(
          tournamentAudit(ctx, tournamentId, {
            action: 'tournament_delete',
            entityType: 'tournament',
            entityId: tournamentId,
            description: `Archived tournament ${t.name}`,
          }),
        ),
      respond: () => json(204, undefined),
    };
  });
  return response;
});
