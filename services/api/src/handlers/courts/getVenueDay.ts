// Org venue-day route (spec 03 PR 3b-2); the logic lives in schedule/org-venue-day.ts.
import { defineHandler } from '../../context';
import { getVenueDay } from '../../schedule/org-venue-day';

export default defineHandler('getVenueDay', (ctx) => getVenueDay(ctx));
