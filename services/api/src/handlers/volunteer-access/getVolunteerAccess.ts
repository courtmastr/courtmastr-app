// GET /tournaments/{tournamentId}/volunteer-access: PIN status per role and the tournament join code (claimed on first
// read). Never a PIN, mask, hash or session (SEC-05).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { volunteerAccessToApi } from '../../serializers';
import { ensureJoinCode } from '../../workspace/join-codes';

export default defineHandler('getVolunteerAccess', async (ctx) => {
  const tournamentId = ctx.request.pathParams.tournamentId;
  const [tournament, secrets] = await Promise.all([ctx.deps.repos.tournaments.get(tournamentId), ctx.deps.repos.volunteer.getSecrets(tournamentId, { consistent: true })]);
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  const result: Schema<'TournamentVolunteerAccess'> = {
    joinCode: await ensureJoinCode(ctx, tournamentId),
    checkin: volunteerAccessToApi(secrets.checkin, ctx.now),
    scorekeeper: volunteerAccessToApi(secrets.scorekeeper, ctx.now),
  };
  return json(200, result);
});
