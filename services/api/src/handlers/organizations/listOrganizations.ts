// GET /orgs (platform admin, AP29): the ORGS index newest first, filtered by q (name or slug) and suspension.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { searchText, withoutKeys } from '../../workspace/common';
import { offsetPage, orgToApi, type OrgProfileRecord } from '../../workspace/orgs';

export default defineHandler('listOrganizations', async (ctx) => {
  const items = await ctx.deps.table.queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': 'ORGS' },
    ScanIndexForward: false,
  });
  const q = searchText(queryString(ctx, 'q') ?? '');
  const suspended = ctx.request.query.suspended;
  const orgs = items
    .map((item) => withoutKeys(item) as unknown as OrgProfileRecord)
    .filter((o) => (q ? searchText(o.name).includes(q) || o.slug.includes(q) : true))
    .filter((o) => (typeof suspended === 'boolean' ? (o.suspended === true) === suspended : true));
  const page = offsetPage(orgs, queryString(ctx, 'cursor'), pageLimit(ctx));
  const result: Schema<'OrganizationPage'> = { items: page.items.map(orgToApi), nextCursor: page.nextCursor };
  return json(200, result);
});
