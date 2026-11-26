// PATCH /tournaments/{tournamentId}/registrations/{registrationId}: seed, bib, payment, team name and players.
// Status is not in RegistrationUpdate (SEC-12); seeds freeze once the bracket exists; player changes move RegLinks.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { RegistrationRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadCategory, loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { hasBracket } from '../../workspace/categories';
import { allowListed, mutateItem } from '../../workspace/common';
import { registrationNotFound, registrationView, relink } from '../../workspace/registrations';

export default defineHandler('updateRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const input = body<Schema<'RegistrationUpdate'>>(ctx);
  const changes = allowListed(input, ['seed', 'bibNumber', 'paymentStatus', 'paymentNote', 'teamName', 'playerId', 'partnerPlayerId'] as const);
  await loadTournament(ctx, tournamentId);
  for (const playerId of [input.playerId, input.partnerPlayerId]) {
    if (playerId && !(await ctx.deps.repos.players.get(tournamentId, playerId))) throw errors.unprocessable('PLAYER_NOT_FOUND', `Player ${playerId} is not on this tournament's roster.`);
  }
  if (input.playerId && input.playerId === input.partnerPlayerId) throw errors.unprocessable('SAME_PLAYER', 'A player cannot partner themselves.');
  if (changes.seed !== undefined) {
    const reg = await ctx.deps.repos.registrations.get(tournamentId, registrationId);
    // Seeds only feed bracket generation; changing one afterwards would silently diverge from the drawn bracket.
    if (reg && hasBracket(await loadCategory(ctx, tournamentId, reg.categoryId))) throw errors.conflict('BRACKET_EXISTS', 'Seeds cannot change once the bracket exists.');
  }
  const { response } = await mutateItem<RegistrationRecord>(ctx, {
    key: keys.registration(tournamentId, registrationId),
    load: () => ctx.deps.repos.registrations.get(tournamentId, registrationId),
    notFound: registrationNotFound,
    build: (current) => ({
      changes,
      decorate: (tx, next) => relink(tx, current, [next.playerId, next.partnerPlayerId].filter((p): p is string => Boolean(p))),
      respond: (next) => json(200, registrationView(next, null), { etag: etag(next.ver) }),
    }),
  });
  return response;
});
