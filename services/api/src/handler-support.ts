// Small helpers shared by handlers.
import { partnerActorId, type UserPrincipal, type VolunteerPrincipal } from './auth/principal';
import type { RequestContext } from './context';
import { errors } from './http/problem';
import type { ApiResponse } from './http/types';
import type { Transaction } from './data/transaction';

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResponse => ({ status, body, headers });

/** The validated request body. The generated validator already enforced the schema, so the cast is safe. */
export const body = <T>(ctx: RequestContext): T => ctx.request.body as T;

export const userPrincipal = (ctx: RequestContext): UserPrincipal => {
  if (ctx.principal.kind !== 'user') throw errors.unauthorized();
  return ctx.principal;
};

export const volunteerPrincipal = (ctx: RequestContext): VolunteerPrincipal => {
  if (ctx.principal.kind !== 'volunteer') throw errors.unauthorized();
  return ctx.principal;
};

/** The caller's internal user id; 403 PROFILE_NOT_CREATED until POST /me has run. */
export const callerUserId = (ctx: RequestContext): string => {
  const userId = userPrincipal(ctx).userId;
  if (!userId) throw errors.forbidden('PROFILE_NOT_CREATED', 'Create your profile with POST /me before using this operation.');
  return userId;
};

/**
 * callerUserId for handlers that write into the caller's own USER#u partition or identity (devices, alert settings,
 * player links): the profile must still exist, so a token that outlives DELETE /me cannot write into the erased
 * partition. 403 PROFILE_NOT_CREATED otherwise.
 */
export const liveCallerUserId = async (ctx: RequestContext): Promise<string> => {
  const userId = callerUserId(ctx);
  if (!(await ctx.deps.repos.users.exists(userId))) {
    throw errors.forbidden('PROFILE_NOT_CREATED', 'Create your profile with POST /me before using this operation.');
  }
  return userId;
};

/**
 * The id recorded as creator or owner of what the caller writes: the user id (as callerUserId), or
 * `partner-<credentialId>` for a partner API key. Only for operations whose authz admits a partner (INT-02).
 */
export const callerActorId = (ctx: RequestContext): string =>
  ctx.principal.kind === 'partner' ? partnerActorId(ctx.principal.credentialId) : callerUserId(ctx);

export const nowIso = (ctx: RequestContext): string => ctx.now.toISOString();

/**
 * Adds the idempotency COMPLETED record to a command transaction (DDB 5.4), so the command and the record commit
 * together. `response` must be the exact response the handler returns.
 */
export const withIdempotency =
  (ctx: RequestContext, response: ApiResponse) =>
  (tx: Transaction): void => {
    if (!ctx.idempotency) return;
    const { item, onConditionFailed } = ctx.idempotency.completionItem(response);
    tx.raw(item, onConditionFailed);
  };

export const pageLimit = (ctx: RequestContext): number => {
  const limit = ctx.request.query.limit;
  return typeof limit === 'number' ? limit : 25;
};

export const queryString = (ctx: RequestContext, name: string): string | undefined => {
  const value = ctx.request.query[name];
  return typeof value === 'string' ? value : undefined;
};

/** A form-style array query parameter (`style: form, explode: false`), as a list of values. */
export const queryList = (ctx: RequestContext, name: string): string[] | undefined => {
  const value = ctx.request.query[name];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return typeof value === 'string' ? value.split(',') : undefined;
};

/** A boolean query parameter (coerced by the validator; the string form is accepted too). */
export const queryFlag = (ctx: RequestContext, name: string): boolean => {
  const value = ctx.request.query[name];
  return value === true || value === 'true';
};
