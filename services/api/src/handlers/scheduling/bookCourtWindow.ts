// Venue-day ledger command (spec 03 PR 3b-2); the logic lives in schedule/commands.ts.
import { defineHandler } from '../../context';
import { bookWindow } from '../../schedule/commands';

export default defineHandler('bookCourtWindow', (ctx) => bookWindow(ctx));
