// Endpoints the app needs that are being added to api/openapi.yaml by the "mobile endpoints" spec change
// (operationIds listMyMatches, putMyDevice, deleteMyDevice, getMyNotificationPreferences,
// updateMyNotificationPreferences, selfCheckIn, resolveAppLink). Until that spec lands in this branch and
// `npm run api:gen` regenerates @courtmastr/api-types, the typed client cannot name these paths, so they go
// through this one adapter with local types. Swap each function body for `api.GET/PUT/...` once the types exist;
// callers do not change.
import { ApiError, getAccessToken, type Problem } from './api';
import { apiBaseUrl, CLIENT_VERSION } from './config';

export type MyMatchStatus = 'scheduled' | 'ready' | 'in_progress' | 'completed' | 'walkover' | 'cancelled';

/** A match of the signed-in player, across every registration (MyMatch in the spec change). */
export interface MyMatch {
  readonly matchId: string;
  readonly tournamentId: string;
  readonly tournamentName?: string;
  readonly tournamentSlug?: string | null;
  readonly categoryId: string;
  readonly categoryName?: string;
  readonly registrationId: string;
  readonly status: MyMatchStatus;
  readonly round?: number;
  readonly opponentName?: string | null;
  readonly partnerName?: string | null;
  readonly courtId?: string | null;
  readonly courtName?: string | null;
  readonly plannedStartAt?: string | null;
  readonly estimatedStartAt?: string | null;
  readonly queuePosition?: number | null;
  readonly score?: string | null;
  readonly won?: boolean | null;
  /** Inside the organizer's check-in window, and not yet checked in. */
  readonly checkInOpen?: boolean;
  readonly checkedIn?: boolean;
  readonly partnerCheckedIn?: boolean | null;
}

export interface MyMatchPage {
  readonly items: MyMatch[];
  readonly nextCursor?: string | null;
}

export type DevicePlatform = 'ios' | 'android';

export interface DeviceRegistration {
  readonly platform: DevicePlatform;
  readonly pushToken: string;
  readonly appVersion?: string;
  readonly locale?: string;
}

export type AlertType = 'court_ready' | 'next_up' | 'check_in_open' | 'schedule_change' | 'result_posted' | 'missed_call';

export type NotificationPreferences = Record<AlertType, boolean>;

export interface SelfCheckInResult {
  readonly registrationId: string;
  readonly checkedIn: boolean;
  readonly participantPresence?: Record<string, boolean>;
}

/** What a scanned code (court QR, venue check-in QR, tournament QR) resolves to. */
export type AppLinkTarget =
  | { readonly kind: 'court'; readonly tournamentId: string; readonly courtId: string; readonly tournamentName?: string; readonly courtName?: string }
  | { readonly kind: 'venue_check_in'; readonly tournamentId: string; readonly venueToken: string; readonly tournamentName?: string }
  | { readonly kind: 'tournament'; readonly tournamentId: string; readonly slug: string; readonly tournamentName?: string };

type Method = 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE';

const request = async <T>(method: Method, path: string, body?: unknown, auth = true): Promise<T> => {
  const headers: Record<string, string> = { Accept: 'application/json', 'X-CourtMastr-Client': CLIENT_VERSION };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth) {
    const token = await getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (cause) {
    throw new ApiError(0, null, cause);
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const parsed: unknown = text ? JSON.parse(text) : undefined;
  if (!response.ok) throw new ApiError(response.status, parsed && typeof parsed === 'object' ? (parsed as Partial<Problem> & Record<string, unknown>) : null);
  return parsed as T;
};

const enc = encodeURIComponent;

export const listMyMatches = (status: 'upcoming' | 'live' | 'completed' | 'all' = 'all', cursor?: string): Promise<MyMatchPage> =>
  request('GET', `/me/matches?status=${status}${cursor ? `&cursor=${enc(cursor)}` : ''}`);

export const putMyDevice = (deviceId: string, registration: DeviceRegistration): Promise<void> =>
  request('PUT', `/me/devices/${enc(deviceId)}`, registration);

export const deleteMyDevice = (deviceId: string): Promise<void> => request('DELETE', `/me/devices/${enc(deviceId)}`);

export const getMyNotificationPreferences = (): Promise<NotificationPreferences> => request('GET', '/me/notification-preferences');

export const updateMyNotificationPreferences = (patch: Partial<NotificationPreferences>): Promise<NotificationPreferences> =>
  request('PATCH', '/me/notification-preferences', patch);

export const selfCheckIn = (tournamentId: string, registrationId: string, venueToken: string, participants: Array<'player' | 'partner'>): Promise<SelfCheckInResult> =>
  request('POST', `/tournaments/${enc(tournamentId)}/registrations/${enc(registrationId)}/self-check-in`, { venueToken, participants });

export const resolveAppLink = (token: string): Promise<AppLinkTarget> => request('GET', `/public/app-links/${enc(token)}`, undefined, false);
