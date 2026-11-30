// DELETE /players/{p}/bib: free the person's bib.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { releasePersonBib } from '../../workspace/bibs';
import { tournamentAudit } from '../../workspace/common';
import { personOfPlayer } from '../../workspace/persons';

export default defineHandler('releasePlayerBib', async (ctx) => {
  const { tournamentId, playerId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const person = await personOfPlayer(ctx, tournamentId, playerId);
  if (!person) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  // Audited in the bib transaction, and only when there was a bib to free (L5).
  await releasePersonBib(ctx, tournament, person, (tx) =>
    tx.put(tournamentAudit(ctx, tournamentId, { action: 'bib.released', entityType: 'player', entityId: playerId, description: `${person.name} has no bib.`, metadata: { personId: person.personId } })),
  );
  return json(200, { playerId, personId: person.personId, bib: null, created: false } satisfies Schema<'PlayerBib'>);
});
