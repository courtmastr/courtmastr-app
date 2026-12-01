// Issue 322 (spec 07 section 10): Google users split from their native account.
//
// Before #315 a first Google sign-in made a second Cognito user (`google_<id>`, other sub, no custom:uid) instead of
// linking the identity to the native user with the same verified email. The Pre Sign-up trigger never fires again
// for an identity that exists, so those splits stay until this check repairs them.
//
// Find: an enabled federated `google_<id>` user whose verified email equals the verified email of exactly one enabled
// native user with no Google identity linked. Two or more native matches, or two or more federated users with that
// email (a reassigned Workspace address), are `ambiguous` and never touched (Pre Sign-up refuses the same cases).
// The native user must be in the table: a missing COGNITO# row for it means the wrong table, and nothing is touched.
// Classify by what the federated account owns in the table: `empty` (no user record, or a profile with nothing but
// its contact row and alert preferences) or `has_data` (anything else, report only).
// Repair (apply, `empty` only), in this order: delete the federated account's app rows in one transaction, delete the
// federated Cognito user, link the Google identity to the native user. Cognito links only an identity that is not a
// user in the pool (AdminLinkProviderForUser SourceUser: "a user who doesn't exist yet in the user pool"; "to link a
// federated user who has previously signed in, you must first delete their existing profile"). If the link fails
// after the delete, the next Google sign-in goes through Pre Sign-up and links itself.
//
// The report carries ids only: never an email or a name.
import { gsiKeys, isConditionalCheckFailed, isTransactionCanceled, keys, type DirectoryUser, type Item, type ProviderLink, type Table, type TransactItem } from '@courtmastr/services-api';

export const GOOGLE_PROVIDER = 'Google';

/** The slice of the user pool the check uses (Cognito in AWS, an in-memory fake in the tests). */
export interface SplitPool {
  listUsers(): Promise<DirectoryUser[]>;
  deleteUser(username: string): Promise<void>;
  linkProvider(link: ProviderLink): Promise<void>;
}

/** USER# rows a federated account gets from a first sign-in with no other activity. Anything else is app data. */
const DISPOSABLE_USER_ROWS = new Set(['PROFILE', 'PII#CONTACT', 'NOTIFPREFS']);
const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;

export type SplitClass = 'empty' | 'has_data';
export type SplitAction =
  | 'none'
  | 'repaired'
  | 'repaired_link_pending'
  | 'skipped_has_data'
  | 'skipped_ambiguous'
  | 'skipped_native_not_in_table'
  /** Rows changed between the read and the delete transaction, or data appeared after it: nothing more was done. */
  | 'needs_review';

export interface SplitEntry {
  readonly federatedSub: string;
  /** One sub for a split; every matching native sub for an ambiguous email. */
  readonly nativeSubs: readonly string[];
  /** Other federated users with the same email (ambiguous entries only). */
  readonly otherFederatedSubs?: readonly string[];
  readonly kind: 'split' | 'ambiguous';
  readonly class?: SplitClass;
  /** Why an account is `has_data`: row kinds only, never values. */
  readonly reasons?: readonly string[];
  readonly action: SplitAction;
  /** Error name when the link after the delete failed (the trigger links on the next Google sign-in). */
  readonly linkError?: string;
}

export interface SplitReport {
  readonly mode: 'check' | 'apply';
  readonly counts: {
    readonly users: number;
    readonly federated: number;
    readonly splits: number;
    readonly empty: number;
    readonly hasData: number;
    readonly ambiguous: number;
    readonly repaired: number;
    readonly linkPending: number;
    readonly needsReview: number;
    readonly nativeNotInTable: number;
  };
  readonly entries: readonly SplitEntry[];
}

const isFederated = (u: DirectoryUser): boolean => u.username.toLowerCase().startsWith(`${GOOGLE_PROVIDER.toLowerCase()}_`);

const providerUserIdOf = (u: DirectoryUser): string => u.username.slice(u.username.indexOf('_') + 1);

interface Candidate {
  readonly federated: DirectoryUser;
  readonly natives: readonly DirectoryUser[];
  /** Other federated users with the same verified email: two Google accounts must never link to one native user. */
  readonly otherFederated: readonly DirectoryUser[];
}

/** Federated users with a verified email that one or more eligible native users share. */
export const findSplits = (users: readonly DirectoryUser[]): Candidate[] => {
  const nativesByEmail = new Map<string, DirectoryUser[]>();
  for (const u of users) {
    if (isFederated(u) || !u.enabled || !u.emailVerified || u.providers.includes(GOOGLE_PROVIDER)) continue;
    nativesByEmail.set(u.email, [...(nativesByEmail.get(u.email) ?? []), u]);
  }
  const federatedByEmail = new Map<string, DirectoryUser[]>();
  for (const u of users) {
    if (isFederated(u) && u.emailVerified) federatedByEmail.set(u.email, [...(federatedByEmail.get(u.email) ?? []), u]);
  }
  return users
    .filter((u) => isFederated(u) && u.enabled && u.emailVerified && providerUserIdOf(u).length > 0)
    .map((federated) => ({
      federated,
      natives: nativesByEmail.get(federated.email) ?? [],
      otherFederated: (federatedByEmail.get(federated.email) ?? []).filter((f) => f.sub !== federated.sub),
    }))
    .filter((c) => c.natives.length > 0)
    .sort((a, b) => a.federated.sub.localeCompare(b.federated.sub));
};

interface Ownership {
  readonly class: SplitClass;
  readonly reasons: string[];
  /** Rows the repair deletes when the account is `empty`. */
  readonly rows: Item[];
}

/** What the federated account owns in the table. Unknown rows count as data: the check errs towards report-only. */
export const classifyAccount = async (table: Table, federatedSub: string, nativeSub: string): Promise<Ownership> => {
  const nativeLink = await table.get(keys.cognitoLink(nativeSub), { consistent: true });
  // Fail closed: a native user the table does not know means this is not the pool's table (or the user never signed
  // in on AWS), and a missing federated row would then wrongly read as `empty`.
  if (!nativeLink) return { class: 'has_data', reasons: ['native_not_in_table'], rows: [] };
  const link = await table.get(keys.cognitoLink(federatedSub), { consistent: true });
  if (!link) return { class: 'empty', reasons: [], rows: [] };
  const userId = typeof link.userId === 'string' ? link.userId : '';
  if (!userId) return { class: 'has_data', reasons: ['link_without_user'], rows: [] };

  const reasons = new Set<string>();
  // Both subs on one profile: deleting it would take the native user's profile with it.
  if (nativeLink.userId === userId) reasons.add('shared_profile');

  const userRows = await table.queryAll({
    KeyConditionExpression: 'PK = :pk',
    ExpressionAttributeValues: { ':pk': keys.userPartition(userId) },
    ConsistentRead: true,
  });
  for (const row of userRows) {
    const sk = String(row.SK);
    if (!DISPOSABLE_USER_ROWS.has(sk)) reasons.add(`user_row:${sk.split('#')[0]}`);
  }
  // Org and tournament memberships are indexed by user on GSI1.
  const memberships = await table.query({
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk',
    ExpressionAttributeValues: { ':pk': keys.userPartition(userId) },
    Limit: 1,
  });
  if (memberships.items.length > 0) reasons.add('membership');
  for (const status of REVIEW_STATUSES) {
    const reviews = await table.queryAll({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': gsiKeys.reviewByStatus(status, '1970-01-01T00:00:00.000Z', 'x').GSI2PK },
    });
    if (reviews.some((r) => r.submitterUserId === userId)) reasons.add('review');
  }

  const sorted = [...reasons].sort();
  return { class: sorted.length === 0 ? 'empty' : 'has_data', reasons: sorted, rows: sorted.length === 0 ? [link, ...userRows] : [] };
};

/** One Delete that succeeds only while the row still holds exactly what was read (no attribute added, changed or removed). */
export const exactDelete = (tableName: string, row: Item): TransactItem => {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const parts = ['attribute_exists(PK)'];
  const attrs = Object.keys(row).filter((k) => k !== 'PK' && k !== 'SK').sort();
  attrs.forEach((attr, i) => {
    names[`#a${i}`] = attr;
    values[`:v${i}`] = row[attr];
    parts.push(`#a${i} = :v${i}`);
  });
  return {
    Delete: {
      TableName: tableName,
      Key: { PK: row.PK, SK: row.SK },
      ConditionExpression: parts.join(' AND '),
      ...(attrs.length ? { ExpressionAttributeNames: names, ExpressionAttributeValues: values } : {}),
    },
  };
};

/** Deletes the rows read, all or none. False when any of them changed since the read. */
const deleteRows = async (table: Table, rows: readonly Item[]): Promise<boolean> => {
  if (rows.length === 0) return true;
  try {
    await table.transactWrite(rows.map((row) => exactDelete(table.name, row)));
    return true;
  } catch (err) {
    if (isTransactionCanceled(err) || isConditionalCheckFailed(err)) return false;
    throw err;
  }
};

export interface SplitCheckOptions {
  readonly pool: SplitPool;
  readonly table: Table;
  readonly apply: boolean;
}

export const runSplitCheck = async ({ pool, table, apply }: SplitCheckOptions): Promise<SplitReport> => {
  const users = await pool.listUsers();
  const entries: SplitEntry[] = [];
  for (const { federated, natives, otherFederated } of findSplits(users)) {
    if (natives.length > 1 || otherFederated.length > 0) {
      entries.push({
        federatedSub: federated.sub,
        nativeSubs: natives.map((n) => n.sub).sort(),
        ...(otherFederated.length ? { otherFederatedSubs: otherFederated.map((f) => f.sub).sort() } : {}),
        kind: 'ambiguous',
        action: 'skipped_ambiguous',
      });
      continue;
    }
    const native = natives[0];
    const owned = await classifyAccount(table, federated.sub, native.sub);
    const base = { federatedSub: federated.sub, nativeSubs: [native.sub], kind: 'split' as const, class: owned.class, ...(owned.reasons.length ? { reasons: owned.reasons } : {}) };
    if (owned.reasons.includes('native_not_in_table')) {
      entries.push({ ...base, action: 'skipped_native_not_in_table' });
      continue;
    }
    if (owned.class === 'has_data') {
      entries.push({ ...base, action: apply ? 'skipped_has_data' : 'none' });
      continue;
    }
    if (!apply) {
      entries.push({ ...base, action: 'none' });
      continue;
    }
    // Re-read right before the delete, so data written since the first read keeps the account.
    const fresh = await classifyAccount(table, federated.sub, native.sub);
    if (fresh.class === 'has_data') {
      entries.push({ ...base, class: 'has_data', reasons: fresh.reasons, action: 'skipped_has_data' });
      continue;
    }
    if (!(await deleteRows(table, fresh.rows))) {
      entries.push({ ...base, action: 'needs_review', reasons: ['rows_changed'] });
      continue;
    }
    // A membership or link written after the read is not in the transaction: look again before Cognito is touched.
    const after = await classifyAccount(table, federated.sub, native.sub);
    if (after.class === 'has_data' || after.rows.length > 0) {
      entries.push({ ...base, action: 'needs_review', reasons: after.reasons.length ? after.reasons : ['rows_reappeared'] });
      continue;
    }
    await pool.deleteUser(federated.username);
    try {
      await pool.linkProvider({ destinationUsername: native.username, providerName: GOOGLE_PROVIDER, providerUserId: providerUserIdOf(federated) });
      entries.push({ ...base, action: 'repaired' });
    } catch (err) {
      console.error('split-check: link after delete failed; the next Google sign-in links through Pre Sign-up:', (err as { name?: string }).name ?? err);
      entries.push({ ...base, action: 'repaired_link_pending', linkError: (err as { name?: string }).name ?? 'Error' });
    }
  }
  const splits = entries.filter((e) => e.kind === 'split');
  return {
    mode: apply ? 'apply' : 'check',
    counts: {
      users: users.length,
      federated: users.filter(isFederated).length,
      splits: splits.length,
      empty: splits.filter((e) => e.class === 'empty').length,
      hasData: splits.filter((e) => e.class === 'has_data').length,
      ambiguous: entries.filter((e) => e.kind === 'ambiguous').length,
      repaired: entries.filter((e) => e.action === 'repaired').length,
      linkPending: entries.filter((e) => e.action === 'repaired_link_pending').length,
      needsReview: entries.filter((e) => e.action === 'needs_review').length,
      nativeNotInTable: entries.filter((e) => e.action === 'skipped_native_not_in_table').length,
    },
    entries,
  };
};

/** Pool and table names are `courtmastr-<env>` (infra/terraform/aws/modules/courtmastr/main.tf, local.prefix). */
const envOf = (name: string): string | null => {
  const m = /^courtmastr-([a-z0-9]+)$/.exec(name.trim().toLowerCase());
  return m ? m[1] : null;
};

/** `--apply` runs only when the pool and the table both belong to the environment the operator named. */
export const assertApplyTarget = (poolName: string, tableName: string, flags: { env?: string; confirmEnv?: string }): void => {
  const wanted = (flags.confirmEnv ?? (flags.env === 'staging' ? 'staging' : undefined))?.toLowerCase();
  if (!wanted) throw new Error('--apply needs --env staging, or --confirm-env <name> for another environment');
  if (flags.env && flags.confirmEnv && flags.env !== flags.confirmEnv) throw new Error('--env and --confirm-env disagree');
  if (envOf(poolName) !== wanted) throw new Error(`--apply refused: the user pool "${poolName}" is not courtmastr-${wanted}`);
  if (envOf(tableName) !== wanted) throw new Error(`--apply refused: the table "${tableName}" is not courtmastr-${wanted}`);
};
