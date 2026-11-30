// GET /court-board: courts with current and on-deck matches, and the waiting matches with their blockers.
import { defineHandler } from '../../context';
import { getCourtBoard } from '../../matches/court-calls';

export default defineHandler('getCourtBoard', async (ctx) => getCourtBoard(ctx, ctx.request.pathParams.tournamentId));
