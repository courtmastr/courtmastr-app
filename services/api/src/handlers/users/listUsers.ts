// GET /users (platform:admin): GSI2 USERS newest first. `q` filters the page by display-name or email prefix and
// `role` by platform role (admin = members of the Cognito admin group; any other value = everyone else).
import type { Schema } from '@courtmastr/api-types';
import { PLATFORM_ADMIN_GROUP } from '../../auth/principal';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { userToApi } from '../../serializers';

export default defineHandler('listUsers', async (ctx) => {
  const { users } = ctx.deps.repos;
  const page = await users.listPage({ limit: pageLimit(ctx), cursor: queryString(ctx, 'cursor') });
  const [contacts, adminSubs] = await Promise.all([
    users.getContacts(page.items.map((u) => u.id)),
    ctx.deps.identity.listSubsInGroup(PLATFORM_ADMIN_GROUP).then((subs) => new Set(subs)),
  ]);
  const q = queryString(ctx, 'q')?.toLowerCase();
  const role = queryString(ctx, 'role');
  const items: Schema<'User'>[] = [];
  for (const user of page.items) {
    const isPlatformAdmin = user.cognitoSub !== undefined && adminSubs.has(user.cognitoSub);
    const view = userToApi({ user, contact: contacts.get(user.id) ?? null }, { isPlatformAdmin });
    if (q && !view.displayName.toLowerCase().startsWith(q) && !view.email.toLowerCase().startsWith(q)) continue;
    if (role && view.role !== role) continue;
    items.push(view);
  }
  const result: Schema<'UserPage'> = { items, nextCursor: page.nextCursor };
  return json(200, result);
});
