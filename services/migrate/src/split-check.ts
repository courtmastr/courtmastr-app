// Issue 322 (spec 07 section 10): Google users split from their native account.
//
// Before #315 a first Google sign-in made a second Cognito user (`google_<id>`, other sub, no custom:uid) instead of
// linking the identity to the native user with the same verified email. The Pre Sign-up trigger never fires again
// for an identity that exists, so those splits stay until this check repairs them.
//
// Find: a federated `google_<id>` user whose verified email equals the verified email of exactly one enabled native
// user with no Google identity linked. Two or more native matches are `ambiguous` and never touched.
// Classify by what the federated account owns in the table: `empty` (no user record, or a profile with nothing but
// its contact row and alert preferences) or `has_data` (anything else, report only).
// Repair (apply, `empty` only), in this order: delete the federated account's app rows in one transaction, delete the
// federated Cognito user, link the Google identity to the native user. Cognito links only an identity that is not a
// user in the pool (AdminLinkProviderForUser SourceUser: "a user who doesn't exist yet in the user pool"; "to link a
// federated user who has previously signed in, you must first delete their existing profile"). If the link fails
// after the delete, the next Google sign-in goes through Pre Sign-up and links itself.
//
// The report carries ids only: never an email or a name.
import { gsiKeys, keys, type DirectoryUser, type Item, type ProviderLink, type Table, type TransactItem } from '@courtmastr/services-api';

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
export type SplitAction = 'none' | 'repaired' | 'repaired_link_pending' | 'skipped_has_data' | 'skipped_ambiguous';

export interface SplitEntry {
  readonly federatedSub: string;
  /** One sub for a split; every matching native sub for an ambiguous email. */
  readonly nativeSubs: readonly string[];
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
  };
  readonly entries: readonly SplitEntry[];
}

const isFederated = (u: DirectoryUser): boolean => u.username.toLowerCase().startsWith(`${GOOGLE_PROVIDER.toLowerCase()}_`);

const providerUserIdOf = (u: DirectoryUser): string => u.username.slice(u.username.indexOf('_') + 1);

interface Candidate {
  readonly federated: DirectoryUser;
  readonly natives: readonly DirectoryUser[];
}

/** Federated users with a verified email that one or more eligible native users share. */
export const findSplits = (users: readonly DirectoryUser[]): Candidate[] => {
  const nativesByEmail = new Map<string, DirectoryUser[]>();
  for (const u of users) {
    if (isFederated(u) || !u.enabled || !u.emailVerified || u.providers.includes(GOOGLE_PROVIDER)) continue;
    nativesByEmail.set(u.email, [...(nativesByEmail.get(u.email) ?? []), u]);
  }
  return users
    .filter((u) => isFederated(u) && u.emailVerified && providerUserIdOf(u).length > 0)
    .map((federated) => ({ federated, natives: nativesByEmail.get(federated.email) ?? [] }))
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
  const link = await table.get(keys.cognitoLink(federatedSub), { consistent: true });
  if (!link) return { class: 'empty', reasons: [], rows: [] };
  const userId = typeof link.userId === 'string' ? link.userId : '';
  if (!userId) return { class: 'has_data', reasons: ['link_without_user'], rows: [] };

  const reasons = new Set<string>();
  const nativeLink = await table.get(keys.cognitoLink(nativeSub), { consistent: true });
  // Both subs on one profile: deleting it would take the native user's profile with it.
  if (nativeLink?.userId === userId) reasons.add('shared_profile');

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

const deleteRows = async (table: Table, rows: readonly Item[]): Promise<void> => {
  if (rows.length === 0) return;
  const items: TransactItem[] = rows.map((row) => ({
    Delete: { TableName: table.name, Key: { PK: row.PK, SK: row.SK }, ConditionExpression: 'attribute_exists(PK)' },
  }));
  await table.transactWrite(items);
};

export interface SplitCheckOptions {
  readonly pool: SplitPool;
  readonly table: Table;
  readonly apply: boolean;
}

export const runSplitCheck = async ({ pool, table, apply }: SplitCheckOptions): Promise<SplitReport> => {
  const users = await pool.listUsers();
  const entries: SplitEntry[] = [];
  for (const { federated, natives } of findSplits(users)) {
    if (natives.length > 1) {
      entries.push({ federatedSub: federated.sub, nativeSubs: natives.map((n) => n.sub).sort(), kind: 'ambiguous', action: 'skipped_ambiguous' });
      continue;
    }
    const native = natives[0];
    const owned = await classifyAccount(table, federated.sub, native.sub);
    const base = { federatedSub: federated.sub, nativeSubs: [native.sub], kind: 'split' as const, class: owned.class, ...(owned.reasons.length ? { reasons: owned.reasons } : {}) };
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
    await deleteRows(table, fresh.rows);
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
    },
    entries,
  };
};

/** `--apply` runs only against the environment the operator named: the pool name must carry it as a segment. */
export const assertApplyTarget = (poolName: string, flags: { env?: string; confirmEnv?: string }): void => {
  const wanted = flags.confirmEnv ?? (flags.env === 'staging' ? 'staging' : undefined);
  if (!wanted) throw new Error('--apply needs --env staging, or --confirm-env <name> for another environment');
  if (flags.env && flags.confirmEnv && flags.env !== flags.confirmEnv) throw new Error('--env and --confirm-env disagree');
  if (!poolName.toLowerCase().split(/[-_]/).includes(wanted.toLowerCase())) {
    throw new Error(`--apply refused: the user pool "${poolName}" is not the "${wanted}" pool`);
  }
};
