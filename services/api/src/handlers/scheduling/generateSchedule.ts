// POST /schedule (ARCH-05): draft planned times computed server-side.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { generateSchedule } from '../../schedule/legacy';

export default defineHandler('generateSchedule', async (ctx) => generateSchedule(ctx, ctx.request.pathParams.tournamentId, body<Schema<'ScheduleGenerationRequest'>>(ctx)));
