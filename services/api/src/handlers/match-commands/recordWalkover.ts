// POST /matches/{m}/walkover: the loser forfeits; the winner must be a participant (SEC-03).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { recordWalkover } from '../../matches/commands';
import { matchTarget } from '../../matches/http';

export default defineHandler('recordWalkover', async (ctx) => recordWalkover(ctx, matchTarget(ctx), body<Schema<'WalkoverRequest'>>(ctx)));
