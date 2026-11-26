// POST /matches/{m}/reset (COR-09): back to not played, optionally reverting the bracket.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { resetMatch } from '../../matches/corrections';

export default defineHandler('resetMatch', async (ctx) => resetMatch(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'MatchResetRequest'>>(ctx)));
