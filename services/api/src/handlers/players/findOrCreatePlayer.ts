// POST /players: find the global player holding the email claim, or create one (201). Org staff may do this for
// anyone; a plain signed-in user only for their own verified email, and then the identity is linked to them.
// The response never carries contact data (SEC-09) and the EMAIL# claim is a server-only conditional put (SEC-10).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { isAnyOrgStaff } from '../../workspace/access';
import { normalizeEmailAddress } from '../../workspace/common';
import { findOrCreateGlobalPlayer, getStatsItem, globalPlayerToApi } from '../../workspace/global-players';

export default defineHandler('findOrCreatePlayer', async (ctx) => {
  const input = body<Schema<'GlobalPlayerCreate'>>(ctx);
  const userId = callerUserId(ctx);
  if (!input.email) throw errors.unprocessable('EMAIL_REQUIRED', 'A global player needs an email (its identity key).');
  const staff = await isAnyOrgStaff(ctx);
  let linkTo: string | undefined;
  if (!staff) {
    const verified = userPrincipal(ctx).email;
    if (!verified || normalizeEmailAddress(verified) !== normalizeEmailAddress(input.email)) {
      throw errors.forbidden('EMAIL_MISMATCH', 'You can only create the player identity of your own verified email.');
    }
    linkTo = userId;
  }
  const { player, created } = await findOrCreateGlobalPlayer(
    ctx,
    { firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, skillLevel: input.skillLevel, userId: linkTo },
    userId,
  );
  const view = globalPlayerToApi(player, created ? undefined : await getStatsItem(ctx, player.id));
  return json(created ? 201 : 200, view, created ? { location: `/v1/players/${player.id}` } : {});
});
