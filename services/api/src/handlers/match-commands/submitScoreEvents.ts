// POST /tournaments/{t}/score-events: offline outbox replay in per-match sequence order (matches/score-events.ts).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { submitScoreEvents } from '../../matches/score-events';

export default defineHandler('submitScoreEvents', async (ctx) => submitScoreEvents(ctx, ctx.request.pathParams.tournamentId, body<Schema<'ScoreEventBatch'>>(ctx)));
