// GET /volunteer-sessions/current: what the caller's session is for. Never echoes the token (SEC-04).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, volunteerPrincipal } from '../../handler-support';

export default defineHandler('getCurrentVolunteerSession', async (ctx) => {
  const session = volunteerPrincipal(ctx);
  const tournament = await ctx.deps.repos.tournaments.get(session.tournamentId);
  const result: Schema<'VolunteerSessionInfo'> = {
    tournamentId: session.tournamentId,
    role: session.role,
    pinRevision: session.pinRevision,
    mode: session.mode,
    expiresAtMs: session.expiresAtMs,
    ...(tournament ? { tournamentName: tournament.name, slug: tournament.slug } : {}),
  };
  return json(200, result);
});
