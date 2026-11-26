// POST /matches/{m}/games/complete: server re-validates the game score; the deciding game completes the match.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { completeGame } from '../../matches/commands';
import { matchTarget } from '../../matches/http';

export default defineHandler('completeGame', async (ctx) => completeGame(ctx, matchTarget(ctx), body<Schema<'GameCompleteRequest'>>(ctx)));
