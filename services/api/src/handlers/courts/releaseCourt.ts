// POST /courts/{c}/release: frees a court whose match is gone or final.
import { defineHandler } from '../../context';
import { releaseCourt } from '../../matches/courts';

export default defineHandler('releaseCourt', async (ctx) => releaseCourt(ctx, ctx.request.pathParams.tournamentId, ctx.request.pathParams.courtId));
