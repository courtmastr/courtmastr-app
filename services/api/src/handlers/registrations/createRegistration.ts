// POST /registrations (organizer entry, E6 prerequisite): a player or a team in one category.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { tournamentAudit } from '../../workspace/common';
import type { RegistrationRecord } from '../../data/repositories';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { actorOf, loadCategory, loadTournament } from '../../matches/support';
import { changePersonBib } from '../../workspace/bibs';
import { personOfPlayer } from '../../workspace/persons';
import { etag } from '../../middleware/conditional';
import { registrationToApi } from '../../views/workspace';
import { assertNotLeagueCategory } from '../../workspace/registrations';

export default defineHandler('createRegistration', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'RegistrationCreate'>>(ctx);
  assertNotLeagueCategory(await loadCategory(ctx, tournamentId, input.categoryId));
  if (input.participantType === 'team' && !input.partnerPlayerId) throw errors.unprocessable('PARTNER_REQUIRED', 'A team registration needs partnerPlayerId.');
  if (input.partnerPlayerId === input.playerId) throw errors.unprocessable('PARTNER_IS_PLAYER', 'The partner must be a different player.');
  for (const playerId of [input.playerId, input.partnerPlayerId].filter((p): p is string => typeof p === 'string')) {
    if (!(await ctx.deps.repos.players.get(tournamentId, playerId))) throw errors.unprocessable('PLAYER_NOT_FOUND', `Player ${playerId} is not on this tournament's roster.`);
  }
  // QA-03: one person, one live entry per category, whether as the player or the partner.
  // shortcut: read-then-write, two simultaneous creates can still both pass; a per-player claim item would close it.
  const people = new Set([input.playerId, input.partnerPlayerId].filter((p): p is string => typeof p === 'string'));
  const taken = (await ctx.deps.repos.registrations.listByCategory(tournamentId, input.categoryId)).find(
    (r) => r.status !== 'withdrawn' && r.status !== 'rejected' && [r.playerId, r.partnerPlayerId].some((p) => typeof p === 'string' && people.has(p)),
  );
  if (taken) throw errors.conflict('PLAYER_ALREADY_ENTERED', 'A player in this entry is already entered in this category.');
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
    ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
    ...(input.paymentNote ? { paymentNote: input.paymentNote } : {}),
    registeredBy: actor,
    registeredAt: now,
    createdAt: now,
    ...(status === 'approved' ? { approvedAt: now, approvedBy: actor } : {}),
    ver: 1,
  };
  // A bib belongs to the first player as a person (slice 2a): claimed on the person, not stored on the entry.
  let bibs: Map<string, number> | undefined;
  if (typeof input.bibNumber === 'number' && input.bibNumber > 0) {
    const person = await personOfPlayer(ctx, tournamentId, input.playerId);
    if (!person) throw errors.unprocessable('PLAYER_NOT_FOUND', `Player ${input.playerId} is not on this tournament's roster.`);
    const { bib } = await changePersonBib(ctx, await loadTournament(ctx, tournamentId), person, input.bibNumber);
    bibs = new Map([[input.playerId, bib]]);
  }
  const view = registrationToApi(record);
  const response = json(201, bibs ? { ...view, bibNumber: bibs.get(input.playerId) ?? null, participantBibs: Object.fromEntries(bibs) } : view, { etag: etag(record.ver), location: `/v1/tournaments/${tournamentId}/registrations/${record.id}` });
  await ctx.deps.repos.registrations.create(record, (tx) => {
    tx.put(tournamentAudit(ctx, tournamentId, { action: 'registration_create', entityType: 'registration', entityId: record.id, description: `Registered ${record.id} (${status})` }));
    withIdempotency(ctx, response)(tx);
  });
  return response;
});
