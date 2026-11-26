// PATCH /tournaments/{tournamentId}: allow-listed fields only (TournamentUpdate). Members, owner, org, status,
// slug claims of other tournaments and volunteer data are separate items behind separate routes (SEC-02).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { TOURNAMENT_UPDATE_FIELDS, type TournamentChanges } from '../../data/repositories/tournaments';
import { body, json, nowIso } from '../../handler-support';
import { ApiError, errors } from '../../http/problem';
import { assertVersion, etag } from '../../middleware/conditional';
import { tournamentToApi } from '../../serializers';
import { datesInOrder } from '../../views/tournaments';
import { assertTimeZone } from '../../workspace/common';

export default defineHandler('updateTournament', async (ctx) => {
  const tournamentId = ctx.request.pathParams.tournamentId;
  const input = body<Schema<'TournamentUpdate'>>(ctx);
  assertTimeZone(input.timezone);
  const changes: TournamentChanges = {};
  for (const field of TOURNAMENT_UPDATE_FIELDS) if (field in input) changes[field] = (input as Record<string, unknown>)[field];

  // Without If-Match a concurrent write between read and update is retried; with If-Match it is a 412.
  for (let attempt = 0; ; attempt += 1) {
    const current = await ctx.deps.repos.tournaments.get(tournamentId, { consistent: true });
    if (!current) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
    assertVersion(ctx.ifMatch, current.ver);
    const startDate = (changes.startDate as string | undefined) ?? current.startDate;
    const endDate = (changes.endDate as string | undefined) ?? current.endDate;
    if (!datesInOrder(startDate, endDate)) throw errors.unprocessable('INVALID_DATE_RANGE', 'endDate must not be before startDate.');
    try {
      const updated = await ctx.deps.repos.tournaments.update(current, changes, nowIso(ctx));
      return json(200, tournamentToApi(updated), { etag: etag(updated.ver) });
    } catch (err) {
      if (err instanceof ApiError && err.status === 412 && ctx.ifMatch === null && attempt < 2) continue;
      throw err;
    }
  }
});
