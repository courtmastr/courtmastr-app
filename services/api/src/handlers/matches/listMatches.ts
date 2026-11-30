// GET /matches: the tournament's MatchStates with filters; `queued=true` reads the court queue index (AP10).
import { defineHandler } from '../../context';
import { json, pageLimit, queryList, queryString } from '../../handler-support';
import { ensureFloorTransition } from '../../matches/consistency';
import { listMatchStates, matchPage } from '../../matches/match-list';
import { loadTournament } from '../../matches/support';
import { matchParticipantNames } from '../../workspace/stats';

export default defineHandler('listMatches', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await ensureFloorTransition(ctx, await loadTournament(ctx, tournamentId));
  const states = await listMatchStates(ctx, tournamentId, {
    categoryId: queryString(ctx, 'categoryId'),
    levelId: queryString(ctx, 'levelId'),
    courtId: queryString(ctx, 'courtId'),
    status: queryList(ctx, 'status'),
    queued: ctx.request.query.queued === true,
    registrationId: queryString(ctx, 'registrationId'),
    updatedSince: queryString(ctx, 'updatedSince'),
  });
  return json(200, matchPage(states, queryString(ctx, 'cursor'), pageLimit(ctx), await matchParticipantNames(ctx, tournamentId, states)));
});
