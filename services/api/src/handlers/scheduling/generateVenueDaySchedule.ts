// Venue-day generate (spec 03 PR 3b-3); the logic lives in schedule/generate.ts.
import { defineHandler } from '../../context';
import { generateVenueDaySchedule } from '../../schedule/generate';

export default defineHandler('generateVenueDaySchedule', (ctx) => generateVenueDaySchedule(ctx));
