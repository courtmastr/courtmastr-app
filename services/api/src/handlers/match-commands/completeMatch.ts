// POST /matches/{m}/complete (COR-01): completion, advancement and court release in one transaction.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { completeMatch } from '../../matches/commands';
import { matchTarget } from '../../matches/http';

export default defineHandler('completeMatch', async (ctx) => completeMatch(ctx, matchTarget(ctx), body<Schema<'CompleteMatchRequest'>>(ctx)));
