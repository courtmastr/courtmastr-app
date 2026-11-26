// PUT /matches/{m}/court-assignment: conditional court claim (409 COURT_BUSY / PLAYER_BUSY).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body } from '../../handler-support';
import { assignMatchCourt } from '../../matches/courts';

export default defineHandler('assignMatchCourt', async (ctx) => assignMatchCourt(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId, body<Schema<'CourtAssignmentRequest'>>(ctx)));
