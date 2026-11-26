// PATCH /tournaments/{tournamentId}/players/{playerId}: names and skill on PLAYER#, email and phone on PII#PLAYER#.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { TournamentPlayerRecord } from '../../data/repositories';
import { transaction } from '../../data/transaction';
import { body, json } from '../../handler-support';
import { buildUpdate } from '../../data/repositories/users';
import { errors } from '../../http/problem';
import { playerToApi } from '../../views/workspace';
import { allowListed, normalizeEmailAddress } from '../../workspace/common';
import { tournamentContacts } from '../../workspace/tournament-players';

export default defineHandler('updateTournamentPlayer', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  const input = body<Schema<'PlayerUpdate'>>(ctx);
  const current = await ctx.deps.repos.players.get(tournamentId, playerId);
  if (!current) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  const now = ctx.now.toISOString();
  const profile = allowListed(input, ['firstName', 'lastName', 'skillLevel'] as const);
  const contactChanges = allowListed(input, ['email', 'phone'] as const);
  if (typeof contactChanges.email === 'string') contactChanges.email = normalizeEmailAddress(contactChanges.email);
  const update = buildUpdate(profile, { updatedAt: now });
  const changed = (): Error => errors.conflict('PLAYER_CHANGED', 'The player changed concurrently; reload and retry.');
  const tx = transaction(ctx.deps.table).update(
    keys.player(tournamentId, playerId),
    update.expression,
    { condition: 'updatedAt = :read', names: update.names, values: { ...update.values, ':read': current.updatedAt } },
    changed,
  );
  const contacts = await tournamentContacts(ctx, tournamentId);
  const contact = { ...(contacts.get(playerId) ?? {}) } as Record<string, unknown>;
  if (Object.keys(contactChanges).length > 0) {
    for (const [field, value] of Object.entries(contactChanges)) {
      if (value === null) delete contact[field];
      else contact[field] = value;
    }
    tx.put({ ...keys.playerContact(tournamentId, playerId), type: 'TournamentPlayerContact', ...contact });
  }
  await tx.commit();
  const next = { ...current, ...profile, updatedAt: now } as Record<string, unknown>;
  for (const [field, value] of Object.entries(profile)) if (value === null) delete next[field];
  return json(200, playerToApi(next as unknown as TournamentPlayerRecord, contact));
});
