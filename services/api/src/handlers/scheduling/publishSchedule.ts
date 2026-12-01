// POST /tournaments/{t}/schedule/publish: the newest draft version becomes the published schedule.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { publishSchedule } from '../../schedule/legacy';

export default defineHandler('publishSchedule', async (ctx) => publishSchedule(ctx, ctx.request.pathParams.tournamentId, body<Schema<'SchedulePublishRequest'>>(ctx)));
