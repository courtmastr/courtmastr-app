// PATCH /tournaments/{tournamentId}/settings: merges the allow-listed settings (TournamentSettingsUpdate is closed).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { etag } from '../../middleware/conditional';
import { mutateTournament, settingsToApi } from '../../workspace/tournaments';

export default defineHandler('updateTournamentSettings', async (ctx) => {
  const input = body<Schema<'TournamentSettingsUpdate'>>(ctx);
  const { response } = await mutateTournament(ctx, ctx.request.pathParams.tournamentId, (t) => ({
    changes: { settings: { ...t.settings, ...input } },
    respond: (next) => json(200, settingsToApi(next.settings), { etag: etag(next.ver) }),
  }));
  return response;
});
