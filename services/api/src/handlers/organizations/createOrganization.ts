// POST /orgs (platform admin). One transaction: PROFILE (adminCount 1), the OSLUG claim (conditional put, SEC-10:
// of two concurrent claims exactly one wins), the first org admin's membership and the org_create audit entry.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { gsiKeys, keys } from '../../data/keys';
import { orgMemberItem } from '../../data/repositories/memberships';
import { transaction } from '../../data/transaction';
import { body, callerUserId, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { cacheKeys } from '../../middleware/membership-cache';
import { etag } from '../../middleware/conditional';
import { assertTimeZone, normalizeEmailAddress, orgAudit } from '../../workspace/common';
import { orgToApi, slugTaken, type OrgProfileRecord } from '../../workspace/orgs';

export default defineHandler('createOrganization', async (ctx) => {
  const input = body<Schema<'OrganizationCreate'>>(ctx);
  const callerId = callerUserId(ctx);
  if (input.timezone !== undefined) assertTimeZone(input.timezone);
  const adminId = input.initialAdminUserId ?? callerId;
  const now = ctx.now.toISOString();
  const org: OrgProfileRecord = {
    id: ctx.deps.ids.next(),
    name: input.name.trim(),
    slug: input.slug,
    ...(input.contactEmail ? { contactEmail: normalizeEmailAddress(input.contactEmail) } : {}),
    ...(input.timezone ? { timezone: input.timezone } : {}),
    sponsors: [],
    adminCount: 1,
    createdBy: callerId,
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, orgToApi(org), { etag: etag(org.ver), location: `/v1/orgs/${org.id}` });
  const tx = transaction(ctx.deps.table)
    .put({ ...keys.org(org.id), ...gsiKeys.orgList(now, org.id), type: 'Org', ...org }, { condition: 'attribute_not_exists(PK)' }, () =>
      errors.conflict('ORG_EXISTS', 'The org already exists.'),
    )
    .put({ ...keys.orgSlug(org.slug), type: 'OrgSlugClaim', orgId: org.id, createdAt: now }, { condition: 'attribute_not_exists(PK)' }, slugTaken)
    .conditionCheck(keys.user(adminId), { condition: 'attribute_exists(PK)' }, () => errors.unprocessable('USER_NOT_FOUND', 'initialAdminUserId names no user.'))
    .put(orgMemberItem({ orgId: org.id, userId: adminId, role: 'admin', addedBy: callerId, now }))
    .put(orgAudit(ctx, org.id, { action: 'org_create', entityType: 'org', entityId: org.id, description: `Created org ${org.name} (${org.slug})`, metadata: { adminId } }));
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  ctx.deps.membershipCache.invalidate(cacheKeys.orgMember(org.id, adminId));
  return response;
});
