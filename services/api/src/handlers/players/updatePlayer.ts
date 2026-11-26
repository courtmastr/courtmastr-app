// PATCH /players/{playerId}: the owner or a platform admin. Names move the directory entry; an email change moves
// the EMAIL# claim in the same transaction (a taken email is 409, SEC-10); contact lives on PII#CONTACT.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { gsiKeys, keys } from '../../data/keys';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { allowListed, mutateItem, normalizeEmailAddress } from '../../workspace/common';
import { claimEmail, getGlobalContact, getGlobalPlayer, getStatsItem, globalPlayerToApi, releaseEmail, type GlobalPlayerRecord } from '../../workspace/global-players';

export default defineHandler('updatePlayer', async (ctx) => {
  const { playerId } = ctx.request.pathParams;
  const input = body<Schema<'GlobalPlayerUpdate'>>(ctx);
  const changes = allowListed(input, ['firstName', 'lastName', 'skillLevel'] as const);
  if (input.email === null) throw errors.unprocessable('EMAIL_REQUIRED', 'A global player keeps an email; change it instead of removing it.');
  const contact = await getGlobalContact(ctx, playerId);
  const newEmail = typeof input.email === 'string' ? normalizeEmailAddress(input.email) : undefined;
  const statsItem = await getStatsItem(ctx, playerId);
  const { response } = await mutateItem<GlobalPlayerRecord>(ctx, {
    key: keys.globalPlayer(playerId),
    load: () => getGlobalPlayer(ctx, playerId),
    notFound: () => errors.notFound('PLAYER_NOT_FOUND', 'Player not found.'),
    build: (current) => {
      if (current.identityStatus === 'merged') throw errors.conflict('PLAYER_MERGED', 'A merged player cannot be edited.');
      const firstName = (changes.firstName as string | undefined) ?? current.firstName;
      const lastName = (changes.lastName as string | undefined) ?? current.lastName;
      const emailChange = newEmail && newEmail !== current.emailClaim ? newEmail : undefined;
      return {
        changes: { ...changes, ...(emailChange ? { emailClaim: emailChange } : {}) },
        derived: changes.firstName !== undefined || changes.lastName !== undefined ? gsiKeys.playerDirectory(lastName, firstName, current.id) : {},
        decorate: (tx) => {
          if (emailChange) {
            claimEmail(tx, emailChange, current.id, ctx.now.toISOString());
            if (current.emailClaim) releaseEmail(tx, current.emailClaim, current.id);
          }
          if (emailChange || input.phone !== undefined) {
            const phone = input.phone === null ? undefined : (input.phone ?? contact.phone);
            tx.put({ ...keys.globalPlayerContact(current.id), type: 'GlobalPlayerContact', playerId: current.id, email: emailChange ?? contact.email, ...(phone ? { phone } : {}) });
          }
        },
        respond: (next) => json(200, globalPlayerToApi(next, statsItem), { etag: etag(next.ver) }),
      };
    },
  });
  return response;
});
