// DELETE /tournaments/{tournamentId}/players/{playerId}: 409 PLAYER_HAS_REGISTRATIONS while a registration (as
// player or partner) references the player; otherwise PLAYER# and PII#PLAYER# go together.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';

export default defineHandler('deleteTournamentPlayer', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  if (!(await ctx.deps.repos.players.get(tournamentId, playerId))) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  const registrations = await ctx.deps.repos.registrations.list(tournamentId);
  if (registrations.some((r) => r.playerId === playerId || r.partnerPlayerId === playerId)) {
    throw errors.conflict('PLAYER_HAS_REGISTRATIONS', 'Delete or reassign the registrations of this player first.');
  }
  await transaction(ctx.deps.table)
    .delete(keys.player(tournamentId, playerId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('PLAYER_NOT_FOUND', 'Player not found.'))
    .delete(keys.playerContact(tournamentId, playerId))
    .commit();
  return json(204, undefined);
});
