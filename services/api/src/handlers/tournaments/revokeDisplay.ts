// DELETE /tournaments/{tournamentId}/displays/{displayId} (organizers): marks the display revoked and frees its slot.
// Its key gets no new ticket; open connections stop receiving events once the realtime access cache expires (60 s).
// Revoking a revoked display is a no-op.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { errors } from '../../http/problem';
import { getDisplay } from '../../workspace/displays';
import { tournamentAudit } from '../../workspace/tournaments';

export default defineHandler('revokeDisplay', async (ctx) => {
  const { tournamentId, displayId } = ctx.request.pathParams;
  const display = await getDisplay(ctx.deps.table, tournamentId, displayId);
  if (!display) throw errors.notFound('DISPLAY_NOT_FOUND', 'Display not found.');
  if (display.revokedAt) return { status: 204 };
  await transaction(ctx.deps.table)
    .update(keys.display(tournamentId, displayId), 'SET revokedAt = :now', { condition: 'attribute_exists(PK) AND attribute_not_exists(revokedAt)', values: { ':now': ctx.now.toISOString() } })
    .update(keys.displayCounter(tournamentId), 'ADD active :minus', { condition: 'active > :zero', values: { ':minus': -1, ':zero': 0 } })
    .put(tournamentAudit(ctx, tournamentId, { action: 'display_revoke', entityType: 'display', entityId: displayId, description: `Revoked display ${display.label}` }))
    .commit();
  return { status: 204 };
});
