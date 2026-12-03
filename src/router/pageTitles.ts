// Browser tab titles for staff screens (#304): "{Page} · {Tournament} · CourtMastr". Public pages set their own
// title (usePublicPageMetadata), so only the routes named here are titled by the router.
import { BRAND_NAME } from '@/constants/branding';

export const STAFF_PAGE_TITLES: Readonly<Record<string, string>> = {
  login: 'Sign in',
  register: 'Create account',
  dashboard: 'My dashboard',
  'tournament-list': 'Tournaments',
  'tournament-create': 'Create tournament',
  'tournament-dashboard': 'Dashboard',
  'tournament-settings': 'Settings',
  'registration-management': 'Registrations',
  participants: 'Participants',
  'tournament-courts': 'Courts',
  'league-create': 'New league',
  'league-home': 'League',
  'league-session': 'League session',
  'match-control': 'Match Control',
  'schedule-planner': 'Planner',
  'tournament-checkin': 'Check-in',
  'match-live-view': 'Live view',
  'tournament-categories': 'Categories',
  'tournament-brackets': 'Brackets',
  'smart-bracket-view': 'Bracket',
  'match-list': 'Matches',
  'scoring-interface': 'Score match',
  'tournament-audit': 'Audit log',
  'tournament-leaderboard': 'Leaderboard',
  'category-leaderboard': 'Leaderboard',
  'tournament-reports': 'Reports',
  'overlay-links': 'Overlays',
  'volunteer-checkin-access': 'Volunteer check-in',
  'volunteer-scoring-access': 'Volunteer scoring',
  'volunteer-checkin-kiosk': 'Check-in',
  'volunteer-scoring-kiosk': 'Scoring',
  'volunteer-scoring-match': 'Score match',
  'volunteer-court-scorer': 'Court scorer',
  'app-link': 'Open link',
  'admin-reviews': 'Reviews',
  'super-dashboard': 'Platform admin',
  'super-orgs': 'Organizations',
  'super-users': 'Users',
  'org-profile': 'Organization',
  'players-list': 'Players',
  'player-profile': 'Player',
  'player-merge': 'Merge players',
  account: 'Account',
  'help-center': 'Help',
  'help-topic': 'Help',
  'player-search': 'Find a player',
  'org-public-home': 'Club home',
  'not-found': 'Page not found',
};

/** "Match Control · Summit Grand Prix 2026 · CourtMastr"; the tournament part is left out when unknown. */
export const formatPageTitle = (page: string, tournamentName?: string | null): string =>
  [page, tournamentName?.trim() || null, BRAND_NAME].filter((part): part is string => Boolean(part)).join(' · ');

/** The title for a route name, or null when the route titles itself. */
export const pageTitleFor = (routeName: unknown, tournamentName?: string | null): string | null => {
  const page = typeof routeName === 'string' ? STAFF_PAGE_TITLES[routeName] : undefined;
  return page ? formatPageTitle(page, tournamentName) : null;
};
