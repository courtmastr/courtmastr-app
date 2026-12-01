import { defineHandler } from '../../context';
import { json, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadMe } from '../../views/me';
import { claimOrgInvitesQuietly } from '../../workspace/org-invites';
import { autoLinkQuietly } from '../../workspace/player-links';

export default defineHandler('getMe', async (ctx) => {
  const principal = userPrincipal(ctx);
  if (!principal.userId) throw errors.notFound('PROFILE_NOT_CREATED', 'Create the profile with POST /me first.');
  // PD-2: roster entries the organizer made with this verified email link on sign-in, with no UI step.
  await autoLinkQuietly(ctx, principal.userId, principal.email);
  await claimOrgInvitesQuietly(ctx, principal.userId, principal.email);
  return json(200, await loadMe(ctx, principal, principal.userId));
});
