// DELETE /tournaments/{tournamentId}/registrations/{registrationId}: 409 IN_BRACKET for a bracket participant
// (withdraw instead); otherwise the registration and its RegLinks go, audited. Attendance belongs to the person and
// stays (slice 2a).
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { tournamentAudit } from '../../workspace/common';
import { assertNotLeagueCategory, inBracket, loadRegistration, playersOf, registrationNotFound } from '../../workspace/registrations';

export default defineHandler('deleteRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const reg = await loadRegistration(ctx, tournamentId, registrationId);
  assertNotLeagueCategory(null, reg);
  if (await inBracket(ctx, reg)) throw errors.conflict('IN_BRACKET', 'The registration is in the bracket; withdraw it instead.');
  const tx = transaction(ctx.deps.table)
    .delete(keys.registration(tournamentId, registrationId), { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': reg.ver } }, registrationNotFound)
    .put(tournamentAudit(ctx, tournamentId, { action: 'registration_delete', entityType: 'registration', entityId: registrationId, description: `Deleted registration ${registrationId}` }));
  for (const p of playersOf(reg)) tx.delete(keys.regLink(tournamentId, registrationId, p));
  await tx.commit();
  return json(204, undefined);
});
