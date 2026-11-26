// GET /players/{playerId}/contact: the owner's or a platform admin's read of the global contact (SEC-09), audited.
import { defineHandler } from '../../context';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { platformAudit } from '../../workspace/common';
import { getGlobalContact, requireGlobalPlayer } from '../../workspace/global-players';

export default defineHandler('getPlayerContact', async (ctx) => {
  const player = await requireGlobalPlayer(ctx, ctx.request.pathParams.playerId);
  const contact = await getGlobalContact(ctx, player.id);
  await transaction(ctx.deps.table)
    .put(platformAudit(ctx, { action: 'player_contact_read', entityType: 'player', entityId: player.id, description: `Contact of player ${player.id} read` }))
    .commit();
  return json(200, { playerId: player.id, email: contact.email ?? null, phone: contact.phone ?? null });
});
