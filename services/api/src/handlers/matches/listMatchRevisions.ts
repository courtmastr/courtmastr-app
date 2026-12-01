// GET /matches/{m}/revisions (organizer-only): the result revisions of a match, newest first (spec 04).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { backfillRevision, needsBackfill, revisionsOf, revisionToApi, sideWithoutPeople } from '../../matches/results';
import { loadMatchState } from '../../matches/support';

export default defineHandler('listMatchRevisions', async (ctx) => {
  const { tournamentId, matchId } = ctx.request.pathParams;
  const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId);
  const stored = await revisionsOf(ctx.deps.table, tournamentId, matchId);
  // A match finalised before revisions existed reads as its revision 1 (spec 04 decision 6).
  const revisions = stored.length === 0 && needsBackfill(ms) ? [backfillRevision(ms, { a: sideWithoutPeople(ms.participant1Id), b: sideWithoutPeople(ms.participant2Id) }, ctx.now.toISOString())] : stored;
  const result: Schema<'ResultRevisionList'> = { items: revisions.reverse().map(revisionToApi) };
  return json(200, result);
});
