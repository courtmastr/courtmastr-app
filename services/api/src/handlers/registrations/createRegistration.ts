// POST /registrations (organizer entry, E6 prerequisite): a player or a team in one category.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { tournamentAudit } from '../../workspace/common';
import type { RegistrationRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { actorOf, loadCategory } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { registrationToApi } from '../../views/workspace';

export default defineHandler('createRegistration', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'RegistrationCreate'>>(ctx);
  await loadCategory(ctx, tournamentId, input.categoryId);
  if (input.participantType === 'team' && !input.partnerPlayerId) throw errors.unprocessable('PARTNER_REQUIRED', 'A team registration needs partnerPlayerId.');
  if (input.partnerPlayerId === input.playerId) throw errors.unprocessable('PARTNER_IS_PLAYER', 'The partner must be a different player.');
  for (const playerId of [input.playerId, input.partnerPlayerId].filter((p): p is string => typeof p === 'string')) {
    if (!(await ctx.deps.repos.players.get(tournamentId, playerId))) throw errors.unprocessable('PLAYER_NOT_FOUND', `Player ${playerId} is not on this tournament's roster.`);
  }
  const now = nowIso(ctx);
  const actor = actorOf(ctx).actorId;
  const status = input.status ?? 'pending';
  const record: RegistrationRecord = {
    id: ctx.deps.ids.next(),
    tournamentId,
    categoryId: input.categoryId,
    participantType: input.participantType,
    playerId: input.playerId,
    ...(input.partnerPlayerId ? { partnerPlayerId: input.partnerPlayerId } : {}),
    ...(input.teamName ? { teamName: input.teamName } : {}),
    status,
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
    ...(input.bibNumber !== undefined ? { bibNumber: input.bibNumber } : {}),
    ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
    ...(input.paymentNote ? { paymentNote: input.paymentNote } : {}),
    registeredBy: actor,
    registeredAt: now,
    createdAt: now,
    ...(status === 'approved' ? { approvedAt: now, approvedBy: actor } : {}),
    ver: 1,
  };
  const response = json(201, registrationToApi(record), { etag: etag(record.ver), location: `/v1/tournaments/${tournamentId}/registrations/${record.id}` });
  await ctx.deps.repos.registrations.create(record, (tx) => {
    tx.put(tournamentAudit(ctx, tournamentId, { action: 'registration_create', entityType: 'registration', entityId: record.id, description: `Registered ${record.id} (${status})` }));
    withIdempotency(ctx, response)(tx);
  });
  return response;
});
