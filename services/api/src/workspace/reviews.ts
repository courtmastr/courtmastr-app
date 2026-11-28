// Reviews (E5): REVIEW#r/META with the AP18 status index. Every submission is stored pending (server-set, SEC-12);
// only platform admins moderate. The public view carries no submitter identity (SEC-09).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { Item } from '../data/table';
import { transaction } from '../data/transaction';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { json, withIdempotency } from '../handler-support';
import { cleanText, withoutKeys } from './common';

export interface ReviewRecord {
  readonly id: string;
  readonly status: Schema<'ReviewStatus'>;
  readonly rating: number;
  readonly quote: string;
  readonly displayName: string;
  readonly organization?: string;
  readonly source: Schema<'ReviewSource'>;
  readonly submitterUserId?: string | null;
  readonly submitterEmail?: string | null;
  readonly tournamentId?: string;
  readonly tournamentName?: string;
  readonly isFeatured: boolean;
  readonly moderationNote?: string;
  readonly moderatedByUserId?: string;
  readonly moderatedAt?: string;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const REVIEW_STATUSES: readonly Schema<'ReviewStatus'>[] = ['pending', 'approved', 'rejected'];

export const reviewItem = (r: ReviewRecord): Item => ({
  ...keys.review(r.id),
  ...gsiKeys.reviewByStatus(r.status, r.createdAt, r.id),
  type: 'Review',
  ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)),
});

export const getReview = async (ctx: RequestContext, id: string): Promise<ReviewRecord | null> => {
  const item = await ctx.deps.table.get(keys.review(id), { consistent: true });
  return item ? (withoutKeys(item) as unknown as ReviewRecord) : null;
};

export const reviewsByStatus = async (ctx: RequestContext, status: Schema<'ReviewStatus'>): Promise<ReviewRecord[]> => {
  const items = await ctx.deps.table.queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': gsiKeys.reviewByStatus(status, '1970-01-01T00:00:00.000Z', 'x').GSI2PK },
    ScanIndexForward: false,
  });
  return items.map((i) => withoutKeys(i) as unknown as ReviewRecord);
};

export const reviewToApi = (r: ReviewRecord): Schema<'ReviewRecord'> => {
  const { ver: _ver, ...rest } = r;
  return rest as Schema<'ReviewRecord'>;
};

export const publicReviewToApi = (r: ReviewRecord): Schema<'PublicReview'> => ({
  id: r.id,
  rating: r.rating,
  quote: r.quote,
  displayName: r.displayName,
  ...(r.organization ? { organization: r.organization } : {}),
  ...(r.tournamentName ? { tournamentName: r.tournamentName } : {}),
  isFeatured: r.isFeatured,
  createdAt: r.createdAt,
});

/** Stores a submission as pending; the tournament name is looked up server-side. */
export const submitReview = async (
  ctx: RequestContext,
  input: Schema<'SubmitReviewPayload'>,
  submitter: { source: Schema<'ReviewSource'>; userId?: string; email?: string },
): Promise<ApiResponse> => {
  let tournamentName: string | undefined;
  if (input.tournamentId) {
    const tournament = await ctx.deps.repos.tournaments.get(input.tournamentId);
    if (!tournament || tournament.archived) throw errors.unprocessable('TOURNAMENT_NOT_FOUND', 'tournamentId names no tournament.');
    tournamentName = tournament.name;
  }
  const quote = cleanText(input.quote, 1000);
  const displayName = cleanText(input.displayName, 80);
  if (quote.length < 10 || !displayName) throw errors.unprocessable('INVALID_REVIEW', 'The review needs a quote of at least 10 characters and a name.');
  const now = ctx.now.toISOString();
  const record: ReviewRecord = {
    id: ctx.deps.ids.next(),
    status: 'pending',
    rating: input.rating,
    quote,
    displayName,
    ...(input.organization ? { organization: cleanText(input.organization, 120) } : {}),
    source: submitter.source,
    submitterUserId: submitter.userId ?? null,
    submitterEmail: submitter.email ?? null,
    ...(input.tournamentId ? { tournamentId: input.tournamentId, tournamentName } : {}),
    isFeatured: false,
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  const response = json(201, { success: true, reviewId: record.id, status: record.status } satisfies Schema<'SubmitReviewResponse'>);
  const tx = transaction(ctx.deps.table).put(reviewItem(record), { condition: 'attribute_not_exists(PK)' });
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
};
