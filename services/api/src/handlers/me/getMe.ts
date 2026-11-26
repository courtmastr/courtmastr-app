import { defineHandler } from '../../context';
import { json, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadMe } from '../../views/me';

export default defineHandler('getMe', async (ctx) => {
  const principal = userPrincipal(ctx);
  if (!principal.userId) throw errors.notFound('PROFILE_NOT_CREATED', 'Create the profile with POST /me first.');
  return json(200, await loadMe(ctx, principal, principal.userId));
});
