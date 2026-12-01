// POST /tournaments. Requires platform:admin, org:admin or org:organizer on body.orgId (authz middleware).
// One transaction writes META, the slug claim and the caller's owner membership (and the idempotency record).
// A partner API key (partner:sync on body.orgId) creates the tournament without an owner membership.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { newTournamentRecord } from '../../data/repositories';
import { body, callerActorId, json, nowIso, withIdempotency } from '../../handler-support';
import { ApiError, errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { cacheKeys } from '../../middleware/membership-cache';
import { tournamentToApi } from '../../serializers';
import { DEFAULT_TOURNAMENT_SETTINGS, datesInOrder, slugSuffix, slugify } from '../../views/tournaments';
import { assertTimeZone } from '../../workspace/common';
import { prepareClaims } from '../../workspace/external-refs';

export default defineHandler('createTournament', async (ctx) => {
  const userId = callerActorId(ctx);
  const isUser = ctx.principal.kind === 'user';
  const input = body<Schema<'TournamentCreate'>>(ctx);
  if (!datesInOrder(input.startDate, input.endDate)) throw errors.unprocessable('INVALID_DATE_RANGE', 'endDate must not be before startDate.');
  assertTimeZone(input.timezone);

  const id = ctx.deps.ids.next();
  const now = nowIso(ctx);
  const claims = await prepareClaims(ctx, input.orgId, { entityType: 'tournament', entityId: id }, input.externalRefs);
  const baseSlug = input.slug ?? slugify(input.name);
  for (let attempt = 0; ; attempt += 1) {
    const slug = input.slug || attempt === 0 ? baseSlug : `${baseSlug}-${slugSuffix()}`;
    const record = newTournamentRecord({
      id,
      name: input.name,
      description: input.description,
      sport: input.sport,
      format: input.format,
      ...(input.kind === 'league' ? { kind: 'league' as const } : {}),
      status: 'draft',
      state: 'DRAFT',
      startDate: input.startDate,
      endDate: input.endDate,
      registrationDeadline: input.registrationDeadline,
      location: input.location,
      timezone: input.timezone,
      maxParticipants: input.maxParticipants,
      // Spec 05 decision 13: a league runs without bibs.
      settings: { ...DEFAULT_TOURNAMENT_SETTINGS, ...(input.settings ?? {}), ...(input.kind === 'league' ? { bibsEnabled: false } : {}) },
      orgId: input.orgId,
      ...(input.externalRefs?.length ? { externalRefs: input.externalRefs } : {}),
      createdBy: userId,
      slug,
      createdAt: now,
    });
    const response = json(201, tournamentToApi(record), { etag: etag(record.ver), location: `/v1/tournaments/${id}` });
    try {
      await ctx.deps.repos.tournaments.create(
        record,
        (tx) => {
          claims(tx);
          withIdempotency(ctx, response)(tx);
        },
        { owner: isUser },
      );
    } catch (err) {
      // A generated slug may collide; retry with a suffix. A slug the caller chose is a 409.
      if (err instanceof ApiError && err.code === 'SLUG_TAKEN' && !input.slug && attempt < 3) continue;
      throw err;
    }
    if (isUser) ctx.deps.membershipCache.invalidate(cacheKeys.tournamentMember(id, userId));
    return response;
  }
});
