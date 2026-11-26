// POST /queue/reset: FIFO or by-round order (matches/queue.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { resetQueue } from '../../matches/queue';

export default defineHandler('resetQueue', async (ctx) => resetQueue(ctx, ctx.request.pathParams.tournamentId, body<Schema<'QueueResetRequest'>>(ctx)));
