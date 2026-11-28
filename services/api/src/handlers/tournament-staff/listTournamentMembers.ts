import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { memberToApi } from '../../serializers';

export default defineHandler('listTournamentMembers', async (ctx) => {
  const tournamentId = ctx.request.pathParams.tournamentId;
  const { tournaments, memberships, users } = ctx.deps.repos;
  const [tournament, page] = await Promise.all([
    tournaments.get(tournamentId),
    memberships.listTournamentMembers(tournamentId, { limit: pageLimit(ctx), cursor: queryString(ctx, 'cursor') }),
  ]);
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  const profiles = await users.getUsers(page.items.map((m) => m.userId));
  const result: Schema<'TournamentMemberPage'> = {
    items: page.items.map((m) => memberToApi(m, profiles.get(m.userId)?.displayName)),
    nextCursor: page.nextCursor,
  };
  return json(200, result);
});
