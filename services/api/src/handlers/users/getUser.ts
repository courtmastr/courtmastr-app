// GET /users/{userId}: platform:admin or self. Includes contact fields (SEC-09: never shown to other users).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { adminUserView, loadProfileOr404 } from '../../views/users';

export default defineHandler('getUser', async (ctx) => {
  const profile = await loadProfileOr404(ctx, ctx.request.pathParams.userId);
  return json(200, await adminUserView(ctx, profile));
});
