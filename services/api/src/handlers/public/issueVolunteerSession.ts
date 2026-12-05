// POST /public/volunteer-sessions: PIN exchange (SEC-04, SEC-05, SEC-08).
// Failure buckets PINIPT 5 / PINIP 10 / PIN 20 per 15 min (the last locks the role and alerts organizers); wrong PIN,
// unknown tournament and disabled role are one 401 INVALID_PIN. `tournamentId` may be the ID, the join code or the slug. kiosk mode is valid only with role checkin.
// A scorekeeper exchange that carries the tournament's signed court QR code (`linkCode`) counts in its own tournament
// bucket and passes the role lock; a code that is missing, expired, forged or for another tournament changes nothing.
// The token is returned once, with Cache-Control: no-store, and never persisted.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { hashIp } from '../../middleware/rate-limit';
import { InvalidAppLink, signingKeys, verifyAppLink } from '../../workspace/app-links';
import { resolveTournamentReference } from '../../workspace/join-codes';

export default defineHandler('issueVolunteerSession', async (ctx) => {
  const input = body<Schema<'VolunteerSessionRequest'>>(ctx);
  const mode = input.mode ?? 'staff';
  if (mode === 'kiosk' && input.role !== 'checkin') throw errors.unprocessable('KIOSK_REQUIRES_CHECKIN', 'Kiosk mode is only available for the check-in role.');
  // PD-6: volunteers may type the join code or the slug. Nothing matching goes on as given, so it fails exactly like
  // a wrong PIN (one 401 INVALID_PIN, counted in the failure buckets; SEC-05).
  const tournamentId = (await resolveTournamentReference(ctx, input.tournamentId)) ?? input.tournamentId;
  let onSite = false;
  if (input.linkCode && input.role === 'scorekeeper' && mode === 'staff') {
    try {
      const link = verifyAppLink(input.linkCode, signingKeys(await ctx.deps.secrets.get('volunteerSessionKey')), ctx.now.getTime());
      onSite = link.kind === 'court_scorer' && link.tournamentId === tournamentId;
    } catch (err) {
      if (!(err instanceof InvalidAppLink)) throw err;
    }
  }
  const issued = await ctx.deps.volunteerSessions.issue({
    tournamentId,
    role: input.role,
    pin: input.pin,
    mode,
    deviceLabel: input.deviceLabel,
    ipHash: `ip:${hashIp(ctx.request.sourceIp, ctx.deps.ipHashSalt)}`,
    onSite,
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
