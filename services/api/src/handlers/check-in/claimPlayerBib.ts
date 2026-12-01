// POST /players/{p}/bib: give the person a bib (the one they hold, the requested number, or the next free one).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { claimPersonBib } from '../../workspace/bibs';
import { tournamentAudit } from '../../workspace/common';
import { personOfPlayer } from '../../workspace/persons';

export default defineHandler('claimPlayerBib', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  const input = body<Schema<'PlayerBibRequest'> | undefined>(ctx) ?? {};
  const tournament = await loadTournament(ctx, tournamentId);
  const person = await personOfPlayer(ctx, tournamentId, playerId);
  if (!person) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  // The audit entry is written in the bib transaction (L5).
  const result = await claimPersonBib(ctx, tournament, person, input, (tx, bib) =>
    tx.put(tournamentAudit(ctx, tournamentId, { action: 'bib.claimed', entityType: 'player', entityId: playerId, description: `${person.name} has bib ${bib}.`, metadata: { personId: person.personId, bib } })),
  );
  return json(200, { playerId, personId: person.personId, bib: result.bib, created: result.created } satisfies Schema<'PlayerBib'>);
});
