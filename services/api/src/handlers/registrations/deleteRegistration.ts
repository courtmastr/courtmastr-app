// DELETE /tournaments/{tournamentId}/registrations/{registrationId}: 409 IN_BRACKET for a bracket participant
// (withdraw instead); otherwise the registration, its RegLinks and check-ins go, audited.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { tournamentAudit } from '../../workspace/common';
import { inBracket, loadRegistration, playersOf, registrationNotFound } from '../../workspace/registrations';

export default defineHandler('deleteRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const reg = await loadRegistration(ctx, tournamentId, registrationId);
  if (await inBracket(ctx, reg)) throw errors.conflict('IN_BRACKET', 'The registration is in the bracket; withdraw it instead.');
  const checkIns = (
    await ctx.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.checkInPrefix },
      ConsistentRead: true,
    })
  ).filter((item) => item.registrationId === registrationId);
  const tx = transaction(ctx.deps.table)
    .delete(keys.registration(tournamentId, registrationId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': reg.ver } }, registrationNotFound)
    .put(tournamentAudit(ctx, tournamentId, { action: 'registration_delete', entityType: 'registration', entityId: registrationId, description: `Deleted registration ${registrationId}` }));
  for (const p of playersOf(reg)) tx.delete(keys.regLink(tournamentId, registrationId, p));
  for (const item of checkIns.slice(0, 90)) tx.delete({ PK: String(item.PK), SK: String(item.SK) });
  await tx.commit();
  return json(204, undefined);
});
