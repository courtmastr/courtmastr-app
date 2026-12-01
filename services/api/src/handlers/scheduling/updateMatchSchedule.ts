// PATCH /matches/{m}/schedule: one match's planned slot (matches/schedule.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { updateMatchSchedule } from '../../schedule/legacy';

export default defineHandler('updateMatchSchedule', async (ctx) => updateMatchSchedule(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'MatchScheduleUpdate'>>(ctx)));
