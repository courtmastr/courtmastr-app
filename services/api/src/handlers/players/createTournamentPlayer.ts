// POST /players (tournament roster, E6 prerequisite). Linking to a global player profile (find-or-create) is E5.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentPlayerContact, TournamentPlayerRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { playerToApi } from '../../views/workspace';

export default defineHandler('createTournamentPlayer', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'PlayerCreate'>>(ctx);
  await loadTournament(ctx, tournamentId);
  const now = nowIso(ctx);
  const record: TournamentPlayerRecord = {
    id: ctx.deps.ids.next(),
    tournamentId,
    firstName: input.firstName,
    lastName: input.lastName,
    ...(input.skillLevel !== undefined ? { skillLevel: input.skillLevel } : {}),
    globalPlayerId: input.globalPlayerId ?? null,
    userId: null,
    createdAt: now,
    updatedAt: now,
  };
  const contact: TournamentPlayerContact = { ...(input.email !== undefined ? { email: input.email } : {}), ...(input.phone !== undefined ? { phone: input.phone } : {}) };
  const response = json(201, playerToApi(record, contact), { location: `/v1/tournaments/${tournamentId}/players/${record.id}` });
  await ctx.deps.repos.players.create(record, contact, withIdempotency(ctx, response));
  return response;
});
