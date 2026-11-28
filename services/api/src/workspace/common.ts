// Shared pieces of the tournament workspace APIs (ADR-001 E5): allow-list helpers, audit entries for tournament,
// org and platform scopes (written inside the command's transaction, COR-08), optimistic-concurrency retries,
// tournament timezone resolution (O17) and the read-modify-write update builder.
import { DEFAULT_CHECKIN_TIMEZONE, formatDateKey } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { TableKey } from '../data/keys';
import { buildUpdate } from '../data/repositories/users';
import { auditItem, orgAuditItem, platformAuditItem, type TournamentRecord } from '../data/repositories/tournaments';
import type { Item } from '../data/table';
import { transaction, type Transaction } from '../data/transaction';
import { withIdempotency } from '../handler-support';
import type { ApiResponse } from '../http/types';
import { assertVersion } from '../middleware/conditional';
import { ApiError, errors } from '../http/problem';
import { actorOf, type AuditDetails } from '../matches/support';

export const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** Copies only the allow-listed fields that are present (null kept: it removes the attribute). */
export const allowListed = <K extends string>(input: object, fields: readonly K[]): Partial<Record<K, unknown>> => {
  const source = input as Record<string, unknown>;
  const out: Partial<Record<K, unknown>> = {};
  for (const field of fields) if (field in source && source[field] !== undefined) out[field] = source[field];
  return out;
};

/** Strips the table's key and index attributes from an item. */
export const withoutKeys = (item: Item): Item => {
  const { PK: _pk, SK: _sk, GSI1PK: _a, GSI1SK: _b, GSI2PK: _c, GSI2SK: _d, GSI3PK: _e, GSI3SK: _f, type: _type, ...rest } = item;
  return rest;
};

export const tournamentAudit = (ctx: RequestContext, tournamentId: string, details: AuditDetails): Item =>
  auditItem({
    id: ctx.deps.ids.next(),
    tournamentId,
    ...actorOf(ctx),
    ...details,
    now: ctx.now.toISOString(),
  });

export const orgAudit = (ctx: RequestContext, orgId: string, details: AuditDetails): Item =>
  orgAuditItem(orgId, {
    id: ctx.deps.ids.next(),
    ...actorOf(ctx),
    ...details,
    now: ctx.now.toISOString(),
  });

export const platformAudit = (ctx: RequestContext, details: AuditDetails): Item =>
  platformAuditItem({
    id: ctx.deps.ids.next(),
    ...actorOf(ctx),
    ...details,
    now: ctx.now.toISOString(),
  });

/**
 * Read-modify-write with optimistic concurrency (DDB 5.5). With If-Match a stale version is a 412; without it a
 * concurrent change between the read and the conditional write is retried a few times before it becomes the 412.
 */
export const withVersionRetry = async <T>(ctx: RequestContext, work: () => Promise<T>, attempts = 3): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412 && ctx.ifMatch === null && attempt < attempts - 1) continue;
      throw err;
    }
  }
};

/**
 * A versioned update of one item inside `tx`: allow-listed `changes` (null removes), `derived` attributes the server
 * sets, `ver + 1` and `updatedAt`, conditioned on the version that was read (`expectedVer`). A failed condition is a
 * 412, which withVersionRetry retries when the caller sent no If-Match.
 */
export const versionedUpdate = (
  tx: Transaction,
  key: TableKey,
  expectedVer: number,
  changes: Record<string, unknown>,
  now: string,
  options: {
    derived?: Record<string, unknown>;
    extraCondition?: string;
    extraNames?: Record<string, string>;
    extraValues?: Record<string, unknown>;
    onConflict?: () => Error;
  } = {},
): void => {
  const update = buildUpdate(changes, {
    ...(options.derived ?? {}),
    updatedAt: now,
    ver: expectedVer + 1,
  });
  const condition = ['#ver = :expectedVer', options.extraCondition].filter(Boolean).join(' AND ');
  tx.update(
    key,
    update.expression,
    {
      condition,
      names: { ...update.names, '#ver': 'ver', ...(options.extraNames ?? {}) },
      values: {
        ...update.values,
        ':expectedVer': expectedVer,
        ...(options.extraValues ?? {}),
      },
    },
    options.onConflict ?? (() => errors.preconditionFailed('The resource changed since it was read.')),
  );
};

/** Applies a change set to a record the way versionedUpdate writes it (null removes). */
export const applyChanges = <T extends object>(record: T, changes: Record<string, unknown>, now: string, ver: number): T => {
  const next: Record<string, unknown> = {
    ...record,
    ...changes,
    updatedAt: now,
    ver,
  };
  for (const [field, value] of Object.entries(changes)) if (value === null) delete next[field];
  return next as T;
};

// ------------------------------------------------------------------ timezones (O17)

/** True for a timezone Intl knows (IANA names such as America/Chicago). */
export const isValidTimeZone = (timeZone: string): boolean => {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
};

export const assertTimeZone = (timeZone: unknown): void => {
  if (typeof timeZone === 'string' && !isValidTimeZone(timeZone)) throw errors.unprocessable('INVALID_TIMEZONE', `${timeZone} is not an IANA timezone.`);
};

/** The check-in day boundary: the tournament's timezone, then its org's, then America/Chicago (O17). */
export const tournamentTimeZone = async (ctx: RequestContext, tournament: TournamentRecord): Promise<string> => {
  if (tournament.timezone && isValidTimeZone(tournament.timezone)) return tournament.timezone;
  if (tournament.orgId) {
    const org = await ctx.deps.table.get({
      PK: `ORG#${tournament.orgId}`,
      SK: 'PROFILE',
    });
    const orgZone = org?.timezone;
    if (typeof orgZone === 'string' && isValidTimeZone(orgZone)) return orgZone;
  }
  return DEFAULT_CHECKIN_TIMEZONE;
};

/** Today's date key in the tournament timezone. */
export const todayKey = async (ctx: RequestContext, tournament: TournamentRecord): Promise<string> =>
  formatDateKey(ctx.now, await tournamentTimeZone(ctx, tournament));

// ------------------------------------------------------------------ text hygiene

/** Removes control characters (except tab and newline) and trims; used on free text that leaves the system. */
export const cleanText = (value: string, maxLength: number): string =>
  value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLength);

/** Lower-cased, trimmed email used for claims and comparisons (SEC-10). */
export const normalizeEmailAddress = (email: string): string => email.trim().toLowerCase();

/** Lower-case search text without accents. */
export const searchText = (value: string): string => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Orders `items` by `ids`, which must name every item exactly once (reorder endpoints). */
export const reorder = <T extends { id: string }>(items: readonly T[], ids: readonly string[], field: string): T[] => {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (ids.length !== items.length || ids.some((id) => !byId.has(id))) {
    throw errors.unprocessable('ORDER_MISMATCH', `${field} must list every existing item exactly once.`);
  }
  return ids.map((id) => byId.get(id)!);
};

/**
 * Versioned read-modify-write of one item (If-Match checked against `ver`, retried without it). `build` returns the
 * change set and the response; `decorate` adds the command's other items (audit, activity) to the transaction.
 */
export const mutateItem = async <R extends { ver: number }>(
  ctx: RequestContext,
  input: {
    key: TableKey;
    load: () => Promise<R | null>;
    notFound: () => Error;
    build: (current: R) => {
      changes: Record<string, unknown>;
      derived?: Record<string, unknown>;
      extraCondition?: string;
      extraNames?: Record<string, string>;
      extraValues?: Record<string, unknown>;
      onConflict?: () => Error;
      decorate?: (tx: Transaction, next: R) => void;
      respond: (next: R) => ApiResponse;
    };
  },
): Promise<{ next: R; response: ApiResponse }> =>
  withVersionRetry(ctx, async () => {
    const current = await input.load();
    if (!current) throw input.notFound();
    assertVersion(ctx.ifMatch, current.ver);
    const plan = input.build(current);
    const now = ctx.now.toISOString();
    const next = applyChanges({ ...current, ...(plan.derived ?? {}) }, plan.changes, now, current.ver + 1);
    const response = plan.respond(next);
    const tx = transaction(ctx.deps.table);
    versionedUpdate(tx, input.key, current.ver, plan.changes, now, plan);
    plan.decorate?.(tx, next);
    withIdempotency(ctx, response)(tx);
    await tx.commit();
    return { next, response };
  });

/** The org a record's external IDs are scoped to; an org-less legacy tournament cannot carry external IDs (INT-03). */
export const orgRequiredForRefs = (orgId: string | undefined | null): string => {
  if (!orgId) throw errors.unprocessable('ORG_REQUIRED', 'External IDs need a tournament that belongs to an organization.');
  return orgId;
};
