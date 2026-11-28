// DELETE /matches/{m}/court-assignment: releases the court and returns the match to the queue.
import { defineHandler } from '../../context';
import { unassignMatchCourt } from '../../matches/courts';

export default defineHandler('unassignMatchCourt', async (ctx) => unassignMatchCourt(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.matchId));
