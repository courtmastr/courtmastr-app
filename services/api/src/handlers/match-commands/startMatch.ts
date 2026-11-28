// POST /matches/{m}/start: -> in_progress, claiming the named court when the match has none yet.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { startMatch } from '../../matches/commands';
import { matchTarget } from '../../matches/http';

export default defineHandler('startMatch', async (ctx) => startMatch(ctx, matchTarget(ctx), body<Schema<'StartMatchRequest'>>(ctx)));
