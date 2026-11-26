// GET /orgs/slug-availability?slug= : true when no OSLUG claim exists (rate limited per caller in the spec).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json, queryString } from '../../handler-support';

export default defineHandler('checkOrgSlug', async (ctx) => {
  const slug = queryString(ctx, 'slug') as string;
  const claim = await ctx.deps.table.get(keys.orgSlug(slug), { consistent: true });
  const result: Schema<'SlugAvailability'> = { slug, available: !claim };
  return json(200, result);
});
