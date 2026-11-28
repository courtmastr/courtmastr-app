// PUT /queue: the listed matches go first, in that order (matches/queue.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { reorderQueue } from '../../matches/queue';

export default defineHandler('reorderQueue', async (ctx) => reorderQueue(ctx, ctx.request.pathParams.tournamentId, body<Schema<'QueueOrderRequest'>>(ctx)));
