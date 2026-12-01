// PATCH /tournaments/{tournamentId}/registrations/{registrationId}: seed, bib, payment, team name and players.
// Status is not in RegistrationUpdate (SEC-12); seeds freeze once the bracket exists; player changes move RegLinks.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { RegistrationRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { assertEntryOffFloor } from '../../matches/floor';
import { loadCategory, loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { hasBracket } from '../../workspace/categories';
import { allowListed, mutateItem } from '../../workspace/common';
import { bibsOfRegistrations, changePersonBib, releasePersonBib } from '../../workspace/bibs';
import { personOfPlayer } from '../../workspace/persons';
import { assertNotLeagueCategory, registrationNotFound, registrationView, relink } from '../../workspace/registrations';

export default defineHandler('updateRegistration', async (ctx) => {
  const { tournamentId, registrationId } = ctx.request.pathParams;
  const input = body<Schema<'RegistrationUpdate'>>(ctx);
  const changes = allowListed(input, ['seed', 'paymentStatus', 'paymentNote', 'teamName', 'playerId', 'partnerPlayerId'] as const);
  const tournament = await loadTournament(ctx, tournamentId);
  for (const playerId of [input.playerId, input.partnerPlayerId]) {
    if (playerId && !(await ctx.deps.repos.players.get(tournamentId, playerId))) throw errors.unprocessable('PLAYER_NOT_FOUND', `Player ${playerId} is not on this tournament's roster.`);
  }
  if (input.playerId && input.playerId === input.partnerPlayerId) throw errors.unprocessable('SAME_PLAYER', 'A player cannot partner themselves.');
  const before = await ctx.deps.repos.registrations.get(tournamentId, registrationId);
  assertNotLeagueCategory(null, before);
  const swapsPlayers = (input.playerId !== undefined && input.playerId !== before?.playerId) || (input.partnerPlayerId !== undefined && input.partnerPlayerId !== before?.partnerPlayerId);
  if (before && swapsPlayers) await assertEntryOffFloor(ctx, tournament, registrationId);
  if (changes.seed !== undefined) {
    const reg = await ctx.deps.repos.registrations.get(tournamentId, registrationId);
    // Seeds only feed bracket generation; changing one afterwards would silently diverge from the drawn bracket.
    if (reg && hasBracket(await loadCategory(ctx, tournamentId, reg.categoryId))) throw errors.conflict('BRACKET_EXISTS', 'Seeds cannot change once the bracket exists.');
  }
  // The bib belongs to the entry's first player as a person (slice 2a): it is set on the person, never stored here.
  if (input.bibNumber !== undefined) {
    const reg = await ctx.deps.repos.registrations.get(tournamentId, registrationId);
    if (!reg) throw registrationNotFound();
    const person = await personOfPlayer(ctx, tournamentId, input.playerId ?? reg.playerId);
    if (!person) throw errors.unprocessable('PLAYER_NOT_FOUND', 'The registration has no roster player.');
    if (input.bibNumber === null || input.bibNumber === 0) await releasePersonBib(ctx, tournament, person);
    else await changePersonBib(ctx, tournament, person, input.bibNumber);
  }
  const bibs = await bibsOfRegistrations(ctx, tournamentId, [{ playerId: input.playerId ?? before?.playerId ?? '', partnerPlayerId: input.partnerPlayerId ?? before?.partnerPlayerId }]);
  const { response } = await mutateItem<RegistrationRecord>(ctx, {
    key: keys.registration(tournamentId, registrationId),
    load: () => ctx.deps.repos.registrations.get(tournamentId, registrationId),
    notFound: registrationNotFound,
    build: (current) => ({
      changes,
      decorate: (tx, next) => relink(tx, current, [next.playerId, next.partnerPlayerId].filter((p): p is string => Boolean(p))),
      respond: (next) => json(200, registrationView(next, null, bibs), { etag: etag(next.ver) }),
    }),
  });
  return response;
});
