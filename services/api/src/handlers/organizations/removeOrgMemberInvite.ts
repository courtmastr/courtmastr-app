// DELETE /orgs/{orgId}/member-invites/{inviteId} (platform:admin or org:admin). By invite id, so no email appears in a
// path or query string (spec 06 4.1). Audited in ORG#o#LOG.
import { defineHandler } from '../../context';
import { callerUserId } from '../../handler-support';
import { removeOrgInvite } from '../../workspace/org-invites';

export default defineHandler('removeOrgMemberInvite', async (ctx) => {
  const { orgId, inviteId } = ctx.request.pathParams;
  await removeOrgInvite(ctx, orgId, inviteId, callerUserId(ctx));
  return { status: 204 };
});
