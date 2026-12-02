// Score entry routing (redesign PR 5b): "Score" on a match in play opens the rally pad; a match not yet started keeps
// the start flow; staff also get "Enter final score". Leaving the pad goes to one place per role.
import type { RouteLocationRaw } from 'vue-router';
import type { Match } from '@/types';

/** Score on this match opens the rally pad (it is in play). */
export const opensRallyPad = (match: Pick<Match, 'status'>): boolean => match.status === 'in_progress';

/** The staff rally pad for a match, with its category and level (CP-012). */
export const rallyPadRoute = (tournamentId: string, match: Pick<Match, 'id' | 'categoryId' | 'levelId'>): RouteLocationRaw => ({
  name: 'scoring-interface',
  params: { tournamentId, matchId: match.id },
  query: {
    ...(match.categoryId ? { category: match.categoryId } : {}),
    ...(match.levelId ? { level: match.levelId } : {}),
  },
});

/**
 * Where Back and "match finished" go from the pad: a PIN volunteer to the scoring kiosk, an organizer or org admin to
 * Match Control, a signed-in scorekeeper to the match list.
 */
export const scoringReturnRoute = (who: { tournamentId: string; pinVolunteer: boolean; canManage: boolean }): RouteLocationRaw => {
  const params = { tournamentId: who.tournamentId };
  if (who.pinVolunteer) return { name: 'volunteer-scoring-kiosk', params };
  return { name: who.canManage ? 'match-control' : 'match-list', params };
};
