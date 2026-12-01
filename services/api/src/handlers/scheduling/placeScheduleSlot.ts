// Venue-day ledger command (spec 03 PR 3b-2); the logic lives in schedule/commands.ts.
import { defineHandler } from '../../context';
import { placeMatchSlot } from '../../schedule/commands';

export default defineHandler('placeScheduleSlot', (ctx) => placeMatchSlot(ctx));
