// PATCH /tournaments/{tournamentId}/courts/{courtId}: rename or renumber (CourtUpdate is closed).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CourtRecord } from '../../data/repositories';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { etag } from '../../middleware/conditional';
import { allowListed, mutateItem } from '../../workspace/common';
import { soleVenueOf } from '../../workspace/venues';

export default defineHandler('updateCourt', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  const venueId = await soleVenueOf(ctx, tournamentId);
  const changes = allowListed(body<Schema<'CourtUpdate'>>(ctx), ['name', 'number'] as const);
  if (changes.number !== undefined) {
    const clash = (await ctx.deps.repos.courts.list(venueId)).find((c) => c.id !== courtId && c.number === changes.number);
    if (clash) throw errors.conflict('COURT_NUMBER_TAKEN', `Court number ${String(changes.number)} is already used by ${clash.name}.`);
  }
  const { response } = await mutateItem<CourtRecord>(ctx, {
    key: keys.court(venueId, courtId),
    load: () => ctx.deps.repos.courts.get(venueId, courtId),
    notFound: () => errors.notFound('COURT_NOT_FOUND', 'Court not found.'),
    build: () => ({ changes, respond: (next) => json(200, courtToApi(next, tournamentId), { etag: etag(next.ver) }) }),
  });
  return response;
});
