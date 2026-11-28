// PUT /tournaments/{tournamentId}/volunteer-access/{role}: set, generate, enable or disable a volunteer PIN.
// - 6 to 8 digits (schema pattern; shorter PINs are a 400) and not trivially guessable (422 PIN_TOO_WEAK).
// - Stored only as scrypt(HMAC(pepper, pin), salt): no mask, no ciphertext, no reveal (O8, SEC-05).
// - A new PIN or disabling bumps pinRevision, which revokes every session of the role; a new PIN clears a lockout.
// - A generated PIN is returned once. It is never written anywhere: the idempotency record stores the result
//   without it, so a replay returns the status only.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { VolunteerRole } from '../../data/repositories';
import { body, callerUserId, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { volunteerAccessToApi } from '../../serializers';
import { auditFor } from '../../views/audit';
import { generatePin, isWeakPin } from '../../volunteer/pin';

export default defineHandler('setVolunteerPin', async (ctx) => {
  const callerId = callerUserId(ctx);
  const tournamentId = ctx.request.pathParams.tournamentId;
  const role = ctx.request.pathParams.role as VolunteerRole;
  const input = body<Schema<'VolunteerPinUpdate'>>(ctx);
  if (input.pin !== undefined && input.generate) throw errors.unprocessable('PIN_AND_GENERATE', 'Pass either pin or generate=true, not both.');
  if (input.pin !== undefined && isWeakPin(input.pin)) {
    throw errors.unprocessable('PIN_TOO_WEAK', 'Choose a PIN that is not one repeated digit or a run like 123456.');
  }
  const pin = input.generate ? generatePin() : input.pin;
  const pinHash = pin ? await ctx.deps.pins.hash(pin) : undefined;
  const bumpRevision = Boolean(pinHash) || !input.enabled;

  const previous = await ctx.deps.repos.volunteer.getSecret(tournamentId, role, { consistent: true });
  const action = input.enabled ? 'volunteer_pin_set' : 'volunteer_pin_disable';
  const description = input.enabled
    ? pinHash
      ? `${input.generate ? 'Generated' : 'Set'} the ${role} PIN`
      : `Enabled the ${role} PIN`
    : `Disabled the ${role} PIN`;
  const nextRevision = (previous?.pinRevision ?? 0) + (bumpRevision ? 1 : 0);

  // The idempotency record commits with the command, so its copy is built before the write: `access` mirrors what
  // the write sets, and the stored copy never contains the PIN.
  const now = ctx.now.toISOString();
  const access = volunteerAccessToApi(
    {
      tournamentId,
      role,
      enabled: input.enabled,
      pinRevision: nextRevision,
      pinSetAt: pinHash ? now : previous?.pinSetAt,
      updatedBy: callerId,
      updatedAt: now,
      lockedUntil: pinHash ? undefined : previous?.lockedUntil,
    },
    ctx.now,
  );
  const generated = input.generate && pin ? { pin } : {};
  ctx.idempotency?.storeRedactedBody({ role, access });

  const updated = await ctx.deps.repos.volunteer.changePin(
    { tournamentId, role, enabled: input.enabled, pinHash, bumpRevision, actorId: callerId, now },
    auditFor(ctx, {
      tournamentId,
      actorId: callerId,
      action,
      entityType: 'volunteer_access',
      entityId: role,
      description,
      metadata: { role, enabled: input.enabled, generated: input.generate === true, pinChanged: Boolean(pinHash), pinRevision: nextRevision },
    }),
    withIdempotency(ctx, json(200, { role, access })),
  );
  ctx.deps.volunteerSessions.invalidate(tournamentId, role);
  const result: Schema<'VolunteerPinResult'> = { role, access: volunteerAccessToApi(updated, ctx.now), ...generated };
  return json(200, result, { 'cache-control': 'no-store' });
});
