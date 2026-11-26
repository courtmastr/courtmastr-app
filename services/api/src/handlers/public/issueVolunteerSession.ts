// POST /public/volunteer-sessions: PIN exchange (SEC-04, SEC-05, SEC-08).
// Failure buckets PINIPT 5 / PINIP 10 / PIN 20 per 15 min (the last locks the role and alerts organizers); wrong PIN,
// unknown tournament and disabled role are one 401 INVALID_PIN. kiosk mode is valid only with role checkin.
// The token is returned once, with Cache-Control: no-store, and never persisted.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { hashIp } from '../../middleware/rate-limit';

export default defineHandler('issueVolunteerSession', async (ctx) => {
  const input = body<Schema<'VolunteerSessionRequest'>>(ctx);
  const mode = input.mode ?? 'staff';
  if (mode === 'kiosk' && input.role !== 'checkin') throw errors.unprocessable('KIOSK_REQUIRES_CHECKIN', 'Kiosk mode is only available for the check-in role.');
  const issued = await ctx.deps.volunteerSessions.issue({
    tournamentId: input.tournamentId,
    role: input.role,
    pin: input.pin,
    mode,
    deviceLabel: input.deviceLabel,
    ipHash: `ip:${hashIp(ctx.request.sourceIp, ctx.deps.ipHashSalt)}`,
  });
  const result: Schema<'VolunteerSession'> = {
    tournamentId: issued.session.tournamentId,
    role: issued.session.role,
    sessionToken: issued.token,
    mode: issued.session.mode,
    pinRevision: issued.session.pinRevision,
    expiresAtMs: issued.expiresAtMs,
    refreshableUntilMs: issued.session.refreshableUntilMs,
  };
  return json(201, result, { 'cache-control': 'no-store' });
});
