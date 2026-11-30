// PUT /players/{p}/bib: move the person to another free bib (release and claim in one transaction).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { changePersonBib } from '../../workspace/bibs';
import { tournamentAudit } from '../../workspace/common';
import { personOfPlayer } from '../../workspace/persons';

export default defineHandler('changePlayerBib', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  const input = body<Schema<'PlayerBibChange'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  const person = await personOfPlayer(ctx, tournamentId, playerId);
  if (!person) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  // The audit entry is written in the bib transaction (L5).
  const result = await changePersonBib(ctx, tournament, person, input.bib, (tx, bib) =>
    tx.put(tournamentAudit(ctx, tournamentId, { action: 'bib.changed', entityType: 'player', entityId: playerId, description: `${person.name} now has bib ${bib}.`, metadata: { personId: person.personId, bib } })),
  );
  return json(200, { playerId, personId: person.personId, bib: result.bib, created: result.created } satisfies Schema<'PlayerBib'>);
});
