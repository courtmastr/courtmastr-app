// One public home per tournament (design review items 8 and 21, PD-5): the legacy spectator pages
// (/tournaments/:id/schedule, /landing, /bracket, /score) send viewers to the matching tab of /t/<slug>.
// Venue-screen tools stay where they are: the schedule display (?view=display), bracket embeds (?embed=true),
// overlays, OBS and champions.
import type { LocationQuery, NavigationGuard, RouteLocationNormalized } from 'vue-router';
import { looksLikeSlug, resolveSlugForTournamentId } from '@/services/publicReadModels';
import { logger } from '@/utils/logger';

export type PublicTab = 'schedule' | 'bracket' | null;

const first = (value: LocationQuery[string]): string | null => (Array.isArray(value) ? (value[0] ?? null) : value);

/** The /t/<slug> query for a legacy link: the tab, plus the division when the old link named one. */
export const publicPageQuery = (tab: PublicTab, query: LocationQuery): Record<string, string> => {
  const out: Record<string, string> = {};
  if (tab && tab !== 'schedule') out.tab = tab;
  const category = first(query.category);
  if (category && category !== 'all') out.category = category;
  return out;
};

/** Venue-screen variants of a legacy page that stay on their own view. */
export const keepsLegacyView = (to: Pick<RouteLocationNormalized, 'query'>): boolean =>
  first(to.query.view) === 'display' || first(to.query.embed) === 'true';

/**
 * A beforeEnter guard: resolves the tournament's slug and redirects to /t/<slug>. When there is no public
 * tournament for the id (or the lookup fails), the old view opens and shows its own not-found state.
 */
export const redirectToPublicPage = (tab: PublicTab): NavigationGuard => async (to) => {
  if (keepsLegacyView(to)) return true;
  const value = String(to.params.tournamentId ?? '');
  if (!value) return true;
  try {
    const slug = (await resolveSlugForTournamentId(value)) ?? (looksLikeSlug(value) ? value : null);
    if (!slug) return true;
    return { name: 'tournament-public-page', params: { slug }, query: publicPageQuery(tab, to.query), replace: true };
  } catch (err) {
    logger.warn('Could not resolve the public page of a legacy link; showing the old view:', err);
    return true;
  }
};
