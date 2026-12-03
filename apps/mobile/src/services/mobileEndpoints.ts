// The mobile endpoints of api/openapi.yaml (listMyMatches, putMyDevice, deleteMyDevice, notification preferences,
// selfCheckIn, resolveAppLink, getMyCheckIn, redeemPlayerCode), called through the typed client and mapped to the flat view models the screens
// use. The mapping lives here so the screens do not depend on the wire shape.
import { api, call, type Schema } from './api';

type ApiMyMatch = Schema<'MyMatch'>;
type ApiPreferences = Schema<'NotificationPreferences'>;

export type MyMatchStatus = Schema<'MatchStatus'>;

/** A match of the signed-in player, flattened for the Today card and the Matches list. */
export interface MyMatch {
  readonly matchId: string;
  readonly tournamentId: string;
  readonly tournamentName?: string;
  readonly tournamentSlug?: string | null;
  /** The tournament has live scores, so the player view may subscribe to its live events. */
  readonly liveScores?: boolean;
  readonly categoryId: string;
  readonly categoryName?: string;
  readonly registrationId: string;
  readonly status: MyMatchStatus;
  readonly round?: number;
  readonly opponentName?: string | null;
  readonly courtId?: string | null;
  readonly courtName?: string | null;
  /** The court the match is called to (on deck, slice 2): the player should get ready to report there. */
  readonly calledCourtId?: string | null;
  readonly calledCourtName?: string | null;
  readonly plannedStartAt?: string | null;
  readonly estimatedStartAt?: string | null;
  readonly queuePosition?: number | null;
  readonly score?: string | null;
  readonly won?: boolean | null;
  /** The caller's registration is checked in today (from /me/registrations). Undefined when unknown. */
  readonly checkedIn?: boolean;
}

export interface MyMatchPage {
  readonly items: MyMatch[];
  readonly nextCursor?: string | null;
}

export const toMyMatch = (item: ApiMyMatch, checkedIn?: boolean): MyMatch => {
  const m = item.match;
  const finished = m.status === 'completed' || m.status === 'walkover';
  return {
    matchId: m.id,
    tournamentId: item.tournament.id,
    tournamentName: item.tournament.name,
    tournamentSlug: item.tournament.slug,
    liveScores: item.tournament.liveScores === true,
    categoryId: m.categoryId,
    categoryName: m.categoryName,
    registrationId: item.registrationId,
    status: m.status,
    round: m.round,
    opponentName: item.opponentName ?? (item.side === 1 ? m.participant2Name : m.participant1Name) ?? null,
    courtId: m.courtId ?? null,
    courtName: m.courtName ?? null,
    calledCourtId: m.calledCourtId ?? null,
    calledCourtName: m.calledCourtName ?? null,
    // A draft time is not the player's to see (R-05): only a published schedule gives a planned time.
    plannedStartAt: m.scheduleStatus === 'published' ? (m.plannedStartAt ?? m.scheduledTime ?? null) : null,
    estimatedStartAt: item.estimatedStartAt,
    queuePosition: item.queuePosition,
    score: m.score ?? null,
    won: finished && m.winnerId ? m.winnerId === item.registrationId : null,
    checkedIn,
  };
};

export const listMyMatches = async (status: 'upcoming' | 'live' | 'completed' | 'all' = 'all', cursor?: string): Promise<{ items: ApiMyMatch[]; nextCursor?: string | null }> =>
  call(api.GET('/me/matches', { params: { query: { status, cursor, limit: 100 } } }));

/** The caller's registrations (roster entries linked to the account), newest first. */
export const myRegistrations = async (): Promise<Schema<'Registration'>[]> =>
  (await call(api.GET('/me/registrations', { params: { query: { limit: 100 } } }))).items;

/** Registrations of the caller that are checked in, by registration id. */
export const checkedInRegistrations = async (): Promise<Set<string>> => {
  const items = await myRegistrations();
  return new Set(items.filter((r) => r.isCheckedIn || r.status === 'checked_in').map((r) => r.id));
};

/** One entry of the caller, shown on Today before any match is scheduled. */
export interface MyEntry {
  readonly tournamentId: string;
  readonly tournamentName: string;
  readonly registrationId: string;
  readonly categoryName: string;
  readonly partnerName: string | null;
  /** Doubles only: whether the partner is present today (null for singles). */
  readonly partnerPresent: boolean | null;
  readonly checkedIn: boolean;
}

/** The caller's entries in one tournament, with names (GET /me/check-in). */
export const myEntries = async (tournamentId: string): Promise<MyEntry[]> => {
  const result = await call(api.GET('/me/check-in', { params: { query: { tournamentId } } }));
  if (!Array.isArray(result.entries)) return [];
  return result.entries.map((e) => ({
    tournamentId,
    tournamentName: result.tournament.name,
    registrationId: e.registrationId,
    categoryName: e.categoryName,
    partnerName: e.partnerName,
    partnerPresent: e.partnerPresent ?? null,
    checkedIn: e.checkedIn,
  }));
};

/** Whether the organizer allows self check-in without the venue QR (PD-4, GET /me/check-in `selfCheckInEnabled`). */
export const isSelfCheckInEnabled = async (tournamentId: string): Promise<boolean> =>
  (await call(api.GET('/me/check-in', { params: { query: { tournamentId } } }))).selfCheckInEnabled;

export type PlayerLinkResult = Schema<'PlayerLinkResult'>;

/** Links the roster entry a player code names to the caller (404 PLAYER_CODE_NOT_FOUND, 409 PLAYER_ALREADY_LINKED). */
export const redeemPlayerCode = (code: string): Promise<PlayerLinkResult> => call(api.POST('/me/player-links', { body: { code } }));

export type DevicePlatform = Schema<'DevicePlatform'>;
export type DeviceRegistration = Schema<'DeviceRegistration'>;

export const putMyDevice = async (deviceId: string, registration: DeviceRegistration): Promise<void> => {
  await call(api.PUT('/me/devices/{deviceId}', { params: { path: { deviceId } }, body: registration }));
};

export const deleteMyDevice = async (deviceId: string): Promise<void> => {
  await call(api.DELETE('/me/devices/{deviceId}', { params: { path: { deviceId } } }));
};

export type AlertType = keyof ApiPreferences['types'];

/** Push master switch plus one switch per alert type. */
export interface NotificationPreferences {
  readonly push: boolean;
  readonly types: Record<AlertType, boolean>;
}

export const getMyNotificationPreferences = async (): Promise<NotificationPreferences> => {
  const prefs = await call(api.GET('/me/notification-preferences'));
  return { push: prefs.push, types: prefs.types };
};

export const updateMyNotificationPreferences = async (patch: { push?: boolean; types?: Partial<Record<AlertType, boolean>> }): Promise<NotificationPreferences> => {
  const prefs = await call(api.PATCH('/me/notification-preferences', { body: patch }));
  return { push: prefs.push, types: prefs.types };
};

export type SelfCheckInResult = Schema<'SelfCheckInResult'>;

/** Checks in the caller's own linked player(s) on a registration, with the venue QR code when one was scanned. */
export const selfCheckIn = (tournamentId: string, registrationId: string, venueCode?: string): Promise<SelfCheckInResult> =>
  call(api.POST('/tournaments/{tournamentId}/registrations/{registrationId}/self-check-in', { params: { path: { tournamentId, registrationId } }, body: venueCode ? { venueCode } : {} }));

export type AppLinkTarget = Schema<'PublicAppLink'>;

/** Resolves a scanned code (court scorer or venue check-in). 404 LINK_INVALID for any bad or expired code. */
export const resolveAppLink = (code: string): Promise<AppLinkTarget> => call(api.POST('/public/app-link-resolutions', { body: { code } }));

/** A league session of the signed-in player (spec 05 5c): lineup place, standby and late, for the Today card. */
export interface MyLeagueSession {
  readonly tournamentId: string;
  readonly tournamentName: string;
  readonly sessionId: string;
  readonly sessionName: string;
  /** The session's hidden league category; its fixtures' matches carry this categoryId. */
  readonly categoryId: string;
  /** The session day, YYYY-MM-DD in the league's time zone. */
  readonly day: string;
  readonly state: Schema<'LeagueSessionState'>;
  readonly inLineup: boolean;
  readonly standby: boolean;
  readonly late: boolean;
}

export const toMyLeagueSession = (item: Schema<'MyLeagueSession'>): MyLeagueSession => ({
  tournamentId: item.tournament.id,
  tournamentName: item.tournament.name,
  sessionId: item.session.id,
  sessionName: item.session.name,
  categoryId: item.session.categoryId,
  day: item.session.day,
  state: item.session.state,
  inLineup: item.inLineup,
  standby: item.standby,
  late: item.late,
});

/** The caller's league sessions that are today's, open or locked (GET /me/league-sessions). */
export const listMyLeagueSessions = async (): Promise<MyLeagueSession[]> => (await call(api.GET('/me/league-sessions'))).items.map(toMyLeagueSession);

/** A role to hand over before the account can be deleted (409 ACCOUNT_HOLDS_LAST_ROLE `blockers`). */
export interface DeletionBlocker {
  readonly kind: 'tournament' | 'org';
  readonly id: string;
  readonly name: string;
  readonly reason: 'last_owner' | 'last_organizer' | 'last_admin';
}

/** Deletes the caller's account (store-required). The server erases the sign-in, profile, devices and alerts. */
export const deleteMyAccount = async (): Promise<void> => {
  await call(api.DELETE('/me', { body: { confirm: 'DELETE' } }));
};
