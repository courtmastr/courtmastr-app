// POST /volunteer-sessions/current/refresh: a fresh 2 h token for the same session, capped at refreshableUntil
// (issue + 12 h). A pinRevision bump or sign-out already makes the current token fail authentication (401).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, volunteerPrincipal } from '../../handler-support';

export default defineHandler('refreshVolunteerSession', async (ctx) => {
  const issued = await ctx.deps.volunteerSessions.refresh(volunteerPrincipal(ctx));
  const result: Schema<'VolunteerSession'> = {
    tournamentId: issued.session.tournamentId,
    role: issued.session.role,
    sessionToken: issued.token,
    mode: issued.session.mode,
    pinRevision: issued.session.pinRevision,
    expiresAtMs: issued.expiresAtMs,
    refreshableUntilMs: issued.session.refreshableUntilMs,
  };
  return json(200, result, { 'cache-control': 'no-store' });
});
