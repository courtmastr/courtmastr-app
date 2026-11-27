// GET /orgs/{orgId}/partner-credentials/{credentialId}/usage (org admins only, #232): daily request and 429 counts of
// one credential, read from its PartnerUsage items (PCRED#c / USAGE#<day>). Days without an item are zeros.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';

const DAY_MS = 86_400_000;

export default defineHandler('getPartnerCredentialUsage', async (ctx) => {
  const { orgId, credentialId } = ctx.request.pathParams;
  const days = typeof ctx.request.query.days === 'number' ? ctx.request.query.days : 30;
  const credential = await ctx.deps.partnerCredentials.get(orgId, credentialId);
  if (!credential) throw errors.notFound('PARTNER_CREDENTIAL_NOT_FOUND', 'Partner credential not found.');
  const today = Date.UTC(ctx.now.getUTCFullYear(), ctx.now.getUTCMonth(), ctx.now.getUTCDate());
  const dates = Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10));
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':pk': keys.partnerUsagePartition(credentialId), ':from': `${keys.partnerUsagePrefix}${dates[0]}`, ':to': `${keys.partnerUsagePrefix}${dates[dates.length - 1]}` },
    ConsistentRead: true,
  });
  const byDay = new Map(items.map((item) => [String(item.SK).slice(keys.partnerUsagePrefix.length), item]));
  const rows: Schema<'PartnerUsageDay'>[] = dates.map((date) => {
    const item = byDay.get(date);
    return { date, requests: Number(item?.requests ?? 0), throttled: Number(item?.throttled ?? 0) };
  });
  const result: Schema<'PartnerCredentialUsage'> = {
    credentialId,
    totals: { requests: rows.reduce((n, r) => n + r.requests, 0), throttled: rows.reduce((n, r) => n + r.throttled, 0) },
    days: rows,
  };
  return json(200, result);
});
