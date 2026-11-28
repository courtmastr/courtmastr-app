// PUT /matches/{m}/scores: replace live game scores (validated against the scoring config).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { replaceMatchScores } from '../../matches/commands';
import { matchTarget } from '../../matches/http';

export default defineHandler('replaceMatchScores', async (ctx) => replaceMatchScores(ctx, matchTarget(ctx), body<Schema<'ScoresReplaceRequest'>>(ctx)));
