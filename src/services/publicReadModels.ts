// Public read models (ADR-001 4.1, 4.5; ARCH-08). Public pages never call the API or read the table: they poll the
// CloudFront-cached JSON objects the projector writes to S3 (`/v1/public/...`, the spec's s3-readmodel routes),
// revalidating with If-None-Match so an unchanged object costs a 304. Requests carry no credential, so every viewer
// shares one CDN cache entry. Legacy links that only carry a tournamentId resolve to the slug through the alias
// object `public/tid/{tournamentId}.json` = `{slug}`.
import { createApiClient, type ApiClient } from '@courtmastr/api-client';
import { API_BASE_URL, toApiError, type Schema } from '@/services/api';

export type PublicTournament = Schema<'PublicTournament'>;
export type PublicMatch = Schema<'PublicMatch'>;
export type PublicSchedule = Schema<'PublicSchedule'>;
export type PublicBracket = Schema<'PublicBracket'>;
export type PublicStandings = Schema<'PublicStandings'>;
export type PublicCourtBoard = Schema<'PublicCourtBoard'>;
export type PublicParticipantPage = Schema<'PublicParticipantPage'>;
export type PublicParticipantSchedule = Schema<'PublicParticipantSchedule'>;
export type PublicChampions = Schema<'PublicChampions'>;
export type PublicLeagueStandings = Schema<'PublicLeagueStandings'>;
export type PublicAnnouncement = Schema<'PublicAnnouncement'>;
export type PublicLiveMatches = { items: PublicMatch[]; updatedAt?: string };
export type PublicTournamentSnapshot = Schema<'TournamentSnapshot'>;
export type PublicOpenTournament = Schema<'PublicOpenTournament'>;

const resolveBase = (base: string): string => {
  if (/^https?:\/\//i.test(base)) return base;
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost';
  return `${origin}${base.startsWith('/') ? '' : '/'}${base}`;
};

/** An anonymous client: no Authorization header, so the CDN can serve every viewer from one cache entry. */
const publicApi: ApiClient = createApiClient(resolveBase(API_BASE_URL), () => null);

/** The outcome of one conditional read. `missing` is a 404: the object does not exist (yet). */
export type ReadModelResult<T> =
  | { readonly kind: 'fresh'; readonly data: T; readonly etag: string | null }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'missing' };

interface Answer<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

const conditional = async <T>(request: (headers: Record<string, string>) => Promise<Answer<T>>, etag?: string | null): Promise<ReadModelResult<T>> => {
  let answer: Answer<T>;
  try {
    answer = await request(etag ? { 'If-None-Match': etag } : {});
  } catch (cause) {
    throw toApiError(0, null, cause);
  }
  const { response } = answer;
  if (response.status === 304) return { kind: 'unchanged' };
  if (response.status === 404 || response.status === 403) return { kind: 'missing' };
  if (!response.ok || answer.data === undefined) throw toApiError(response.status, answer.error);
  return { kind: 'fresh', data: answer.data, etag: response.headers.get('etag') };
};

/** Tournaments open for registration across orgs (issue 261); `missing` until the projector first writes it. */
export const fetchPublicOpenTournaments = (etag?: string | null): Promise<ReadModelResult<Schema<'PublicOpenTournamentPage'>>> =>
  conditional((headers) => publicApi.GET('/public/open-tournaments', { headers }), etag);

export const fetchPublicTournament = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicTournament>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}', { params: { path: { slug } }, headers }), etag);

export const fetchPublicSchedule = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicSchedule>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/schedule', { params: { path: { slug } }, headers }), etag);

export const fetchPublicLive = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicLiveMatches>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/live', { params: { path: { slug } }, headers }), etag) as Promise<ReadModelResult<PublicLiveMatches>>;

export const fetchPublicCourts = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicCourtBoard>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/courts', { params: { path: { slug } }, headers }), etag);

export const fetchPublicParticipants = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicParticipantPage>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/participants', { params: { path: { slug } }, headers }), etag);

export const fetchPublicParticipantSchedule = (slug: string, registrationId: string, etag?: string | null): Promise<ReadModelResult<PublicParticipantSchedule>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/participants/{registrationId}', { params: { path: { slug, registrationId } }, headers }), etag);

export const fetchPublicChampions = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicChampions>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/champions', { params: { path: { slug } }, headers }), etag);

/** A league's table (spec 05 5c); `missing` for a tournament or before the first projection. */
export const fetchPublicLeagueStandings = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicLeagueStandings>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/league-standings', { params: { path: { slug } }, headers }), etag);

export const fetchPublicAnnouncements = (slug: string, etag?: string | null): Promise<ReadModelResult<{ items: PublicAnnouncement[] }>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/announcements', { params: { path: { slug } }, headers }), etag) as Promise<ReadModelResult<{ items: PublicAnnouncement[] }>>;

export const fetchPublicMatch = (slug: string, matchId: string, etag?: string | null): Promise<ReadModelResult<PublicMatch>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/matches/{matchId}', { params: { path: { slug, matchId } }, headers }), etag);

export const fetchPublicSnapshot = (slug: string, etag?: string | null): Promise<ReadModelResult<PublicTournamentSnapshot>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/snapshot', { params: { path: { slug } }, headers }), etag);

export const fetchPublicBracket = (slug: string, categoryId: string, levelId?: string | null, etag?: string | null): Promise<ReadModelResult<PublicBracket>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/categories/{categoryId}/bracket', {
    params: { path: { slug, categoryId }, query: levelId ? { levelId } : {} },
    headers,
  }), etag);

export const fetchPublicStandings = (slug: string, categoryId: string, levelId?: string | null, etag?: string | null): Promise<ReadModelResult<PublicStandings>> =>
  conditional((headers) => publicApi.GET('/public/tournaments/{slug}/categories/{categoryId}/standings', {
    params: { path: { slug, categoryId }, query: levelId ? { levelId } : {} },
    headers,
  }), etag);

/** Creates a public live ticket for the WebSocket (only when PUBLIC_WS_ENABLED; ADR-001 section 9 O4). */
/** A live ticket for the tournament; a venue display sends its `displayKey` (spec 01 section 3a). */
export const createPublicLiveTicket = async (slug: string, displayKey?: string): Promise<Schema<'LiveTicket'>> => {
  const { data, error, response } = await publicApi.POST('/public/tournaments/{slug}/live-tickets', {
    params: { path: { slug } },
    ...(displayKey ? { body: { displayKey } } : {}),
  });
  if (!response.ok || !data) throw toApiError(response.status, error);
  return data;
};

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** True when the route parameter is already a slug rather than an opaque tournament id. */
export const looksLikeSlug = (value: string): boolean => SLUG.test(value);

/**
 * The slug for a legacy tournamentId link, from the alias object `public/tid/{tournamentId}.json`. Returns null
 * when there is no alias (unknown tournament, or one that is not public).
 */
export const resolveSlugForTournamentId = async (tournamentId: string): Promise<string | null> => {
  if (!ID.test(tournamentId)) return null;
  let response: Response;
  try {
    response = await fetch(`${resolveBase(API_BASE_URL)}/public/tid/${encodeURIComponent(tournamentId)}.json`, { headers: { accept: 'application/json' } });
  } catch (cause) {
    throw toApiError(0, null, cause);
  }
  if (response.status === 404 || response.status === 403) return null;
  if (!response.ok) throw toApiError(response.status, null);
  const body = (await response.json()) as { slug?: unknown };
  return typeof body.slug === 'string' && SLUG.test(body.slug) ? body.slug : null;
};
