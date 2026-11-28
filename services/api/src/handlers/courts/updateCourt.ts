// PATCH /tournaments/{tournamentId}/courts/{courtId}: rename, renumber, or link to (null: unlink from) a catalogue court
// of the tournament's org (#230). CourtUpdate is closed.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CourtRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { assertLinkableCatalogCourt } from '../../workspace/catalog-courts';
import { allowListed, mutateItem } from '../../workspace/common';

export default defineHandler('updateCourt', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const changes = allowListed(body<Schema<'CourtUpdate'>>(ctx), ['name', 'number', 'catalogCourtId'] as const);
  if (changes.number !== undefined || typeof changes.catalogCourtId === 'string') {
    const courts = await ctx.deps.repos.courts.list(tournamentId);
    const clash = changes.number !== undefined ? courts.find((c) => c.id !== courtId && c.number === changes.number) : undefined;
    if (clash) throw errors.conflict('COURT_NUMBER_TAKEN', `Court number ${String(changes.number)} is already used by ${clash.name}.`);
    if (typeof changes.catalogCourtId === 'string') {
      const current = courts.find((c) => c.id === courtId);
      if (!current) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
      if (current.catalogCourtId !== changes.catalogCourtId) {
        const tournament = await loadTournament(ctx, tournamentId);
        await assertLinkableCatalogCourt(ctx, tournament.orgId, changes.catalogCourtId, courts, courtId);
      }
    }
  }
  const { response } = await mutateItem<CourtRecord>(ctx, {
    key: keys.court(tournamentId, courtId),
    load: () => ctx.deps.repos.courts.get(tournamentId, courtId),
    notFound: () => errors.notFound('COURT_NOT_FOUND', 'Court not found.'),
    build: () => ({ changes, respond: (next) => json(200, courtToApi(next), { etag: etag(next.ver) }) }),
  });
  return response;
});
