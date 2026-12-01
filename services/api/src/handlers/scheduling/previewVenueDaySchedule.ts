// Venue-day preview (spec 03 PR 3b-3); the logic lives in schedule/generate.ts.
import { defineHandler } from '../../context';
import { previewVenueDaySchedule } from '../../schedule/generate';

export default defineHandler('previewVenueDaySchedule', (ctx) => previewVenueDaySchedule(ctx));
