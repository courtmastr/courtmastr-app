// GET /tournaments/{tournamentId}/courts/{courtId}/matches: the court's current match and its planned/assigned ones.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryList, queryString } from '../../handler-support';
import { errors } from '../../http/problem';
import { listMatchStates, matchPage } from '../../matches/match-list';
import { matchParticipantNames } from '../../workspace/stats';

export default defineHandler('listCourtMatches', async (ctx) => {
  const { tournamentId, courtId } = ctx.request.pathParams;
  if (!(await ctx.deps.repos.courts.get(tournamentId, courtId))) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
  const status = queryList(ctx, 'status');
  const states = (await listMatchStates(ctx, tournamentId, { status })).filter((ms) => ms.courtId === courtId || ms.plannedCourtId === courtId);
  states.sort((a, b) => (a.plannedStartAt ?? '').localeCompare(b.plannedStartAt ?? '') || a.queueOrder - b.queueOrder);
  const page: Schema<'MatchPage'> = matchPage(states, queryString(ctx, 'cursor'), pageLimit(ctx), await matchParticipantNames(ctx, tournamentId, states));
  return json(200, page);
});
