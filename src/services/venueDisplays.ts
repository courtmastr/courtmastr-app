// Venue displays (spec 01): TV boards, overlays and OBS sources get live push on every tournament through a display key.
// The key comes back once, on create; links carry it in the URL fragment so it never reaches a server or a log.
import { api, call, type CallOptions, type Schema } from '@/services/api';

export type VenueDisplay = Schema<'Display'>;
export type VenueDisplayList = Schema<'DisplayList'>;

export const listVenueDisplays = (tournamentId: string, options: CallOptions = { toast: 'Failed to load displays' }): Promise<VenueDisplayList> =>
  call(api.GET('/tournaments/{tournamentId}/displays', { params: { path: { tournamentId } } }), options);

export const createVenueDisplay = (tournamentId: string, label: string): Promise<Schema<'DisplayIssued'>> =>
  call(api.POST('/tournaments/{tournamentId}/displays', { params: { path: { tournamentId } }, body: { label } }), { toast: false });

export const revokeVenueDisplay = async (tournamentId: string, displayId: string): Promise<void> => {
  await call(api.DELETE('/tournaments/{tournamentId}/displays/{displayId}', { params: { path: { tournamentId, displayId } } }), { toast: 'Failed to revoke display' });
};

/** A screen URL with the display key in its fragment (`#dk=`), never in the query string. */
export const withDisplayKey = (url: string, key: string): string => `${url}#dk=${encodeURIComponent(key)}`;
