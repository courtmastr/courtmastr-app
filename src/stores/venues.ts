// Org venues (spec 03): the places with courts an org owns, and which one a tournament plays at.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey, type Schema } from '@/services/api';

export type Venue = Schema<'Venue'>;

export const useVenueStore = defineStore('venues', () => {
  const venues = ref<Venue[]>([]);

  const loadVenues = async (orgId: string): Promise<Venue[]> => {
    venues.value = await collectPages((cursor) =>
      call(api.GET('/orgs/{orgId}/venues', { params: { path: { orgId }, query: { cursor, limit: 100 } } }), { toast: 'Could not load venues' }),
    );
    return venues.value;
  };

  const createVenue = async (orgId: string, name: string): Promise<Venue> => {
    const venue = await call(
      api.POST('/orgs/{orgId}/venues', { params: { path: { orgId }, header: { 'Idempotency-Key': newIdempotencyKey() } }, body: { name } }),
      { toast: false },
    );
    venues.value = [...venues.value, venue];
    return venue;
  };

  /** Refused with VENUE_IN_USE or VENUE_HAS_PLAN while the current venue still holds this tournament's matches. */
  const setTournamentVenue = (tournamentId: string, venueId: string): Promise<Venue> =>
    call(
      api.PUT('/tournaments/{tournamentId}/venue', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { venueId },
      }),
      { toast: false },
    );

  return { venues, loadVenues, createVenue, setTournamentVenue };
});
