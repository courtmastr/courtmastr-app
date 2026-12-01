// @vitest-environment node
// Issue 322 (spec 07 section 10): `cognito split-check` finds Google users split from their native account,
// repairs only the ones that own nothing and never touches the rest.
import { beforeEach, describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { ensureTable, gsiKeys, keys, Table, type DirectoryUser, type ProviderLink } from '@courtmastr/services-api';
import { assertApplyTarget, findSplits, runSplitCheck, type SplitPool } from '../src/split-check';

class FakePool implements SplitPool {
  users: DirectoryUser[] = [];
  links: ProviderLink[] = [];
  deleted: string[] = [];
  failLink = false;

  add(u: Partial<DirectoryUser> & { username: string; sub: string; email: string }): void {
    this.users.push({ emailVerified: true, enabled: true, providers: [], ...u });
  }

  async listUsers(): Promise<DirectoryUser[]> {
    return this.users.map((u) => ({ ...u, providers: [...u.providers] }));
  }

  async deleteUser(username: string): Promise<void> {
    this.deleted.push(username);
    this.users = this.users.filter((u) => u.username !== username);
  }

  async linkProvider(link: ProviderLink): Promise<void> {
    if (this.failLink) throw Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' });
    // Cognito refuses an identity that is still a user in the pool.
    if (this.users.some((u) => u.username.toLowerCase() === `google_${link.providerUserId}`)) throw Object.assign(new Error('exists'), { name: 'InvalidParameterException' });
    this.links.push(link);
    this.users = this.users.map((u) => (u.username === link.destinationUsername ? { ...u, providers: [...u.providers, link.providerName] } : u));
  }
}

const EMAIL = 'ana@example.test';
let pool: FakePool;
let table: Table;

const profile = async (sub: string, userId: string): Promise<void> => {
  await table.put({ Item: { ...keys.cognitoLink(sub), type: 'CognitoLink', sub, userId, createdAt: '2026-11-01T00:00:00.000Z' } });
  await table.put({ Item: { ...keys.user(userId), type: 'User', id: userId, displayName: 'x', createdAt: '2026-11-01T00:00:00.000Z' } });
  await table.put({ Item: { ...keys.userContact(userId), type: 'UserContact', email: EMAIL } });
};

beforeEach(async () => {
  const client = createFakeDocumentClient();
  const name = `cm-split-${Math.random().toString(36).slice(2, 8)}`;
  await ensureTable(client, name);
  table = new Table(client, name);
  pool = new FakePool();
  pool.add({ username: 'native-ana', sub: 'sub-native', email: EMAIL, uid: 'uAna' });
  await profile('sub-native', 'uAna');
});

describe('cognito split-check (#322)', () => {
  it('reports nothing when no Google user is split', async () => {
    pool.add({ username: 'native-ben', sub: 'sub-ben', email: 'ben@example.test' });
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.counts).toMatchObject({ users: 2, federated: 0, splits: 0, repaired: 0 });
    expect(report.entries).toEqual([]);
  });

  it('repairs an empty split: app rows and the federated user go, the identity links to the native user', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');

    const check = await runSplitCheck({ pool, table, apply: false });
    expect(check.entries).toEqual([{ federatedSub: 'sub-fed', nativeSubs: ['sub-native'], kind: 'split', class: 'empty', action: 'none' }]);
    expect(pool.deleted).toEqual([]);
    expect(await table.get(keys.user('uFed'))).toBeDefined();

    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries).toEqual([{ federatedSub: 'sub-fed', nativeSubs: ['sub-native'], kind: 'split', class: 'empty', action: 'repaired' }]);
    expect(pool.deleted).toEqual(['google_123']);
    expect(pool.links).toEqual([{ destinationUsername: 'native-ana', providerName: 'Google', providerUserId: '123' }]);
    expect(await table.get(keys.cognitoLink('sub-fed'))).toBeUndefined();
    expect(await table.get(keys.user('uFed'))).toBeUndefined();
    expect(await table.get(keys.userContact('uFed'))).toBeUndefined();
    expect(await table.get(keys.user('uAna'))).toBeDefined();

    // A second run finds nothing to do.
    const again = await runSplitCheck({ pool, table, apply: true });
    expect(again.counts).toMatchObject({ splits: 0, repaired: 0 });
    expect(pool.links).toHaveLength(1);
  });

  it('repairs a federated user with no app record at all', async () => {
    pool.add({ username: 'google_9', sub: 'sub-fed', email: EMAIL });
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries[0]).toMatchObject({ class: 'empty', action: 'repaired' });
  });

  it('reports a split that holds a membership and leaves it untouched', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');
    await table.put({ Item: { ...keys.orgMember('o1', 'uFed'), ...gsiKeys.orgMemberByUser('uFed', 'o1'), type: 'OrgMember', role: 'organizer' } });
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries).toEqual([{ federatedSub: 'sub-fed', nativeSubs: ['sub-native'], kind: 'split', class: 'has_data', reasons: ['membership'], action: 'skipped_has_data' }]);
    expect(pool.deleted).toEqual([]);
    expect(pool.links).toEqual([]);
    expect(await table.get(keys.user('uFed'))).toBeDefined();
  });

  it('counts a player link, a review or a shared profile as data', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');
    await table.put({ Item: { ...keys.userPlayerLink('uFed', 'gp1'), type: 'UserPlayerLink' } });
    await table.put({ Item: { ...keys.review('r1'), ...gsiKeys.reviewByStatus('pending', '2026-11-02T00:00:00.000Z', 'r1'), type: 'Review', submitterUserId: 'uFed' } });
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries[0]).toMatchObject({ class: 'has_data', reasons: ['review', 'user_row:PLAYER'], action: 'skipped_has_data' });

    // Both subs on one profile: deleting it would remove the native user's profile.
    const shared = new FakePool();
    shared.add({ username: 'native-ana', sub: 'sub-native', email: EMAIL });
    shared.add({ username: 'google_7', sub: 'sub-fed2', email: EMAIL });
    await table.put({ Item: { ...keys.cognitoLink('sub-fed2'), type: 'CognitoLink', sub: 'sub-fed2', userId: 'uAna' } });
    const sharedReport = await runSplitCheck({ pool: shared, table, apply: true });
    expect(sharedReport.entries[0]).toMatchObject({ class: 'has_data', reasons: ['shared_profile'], action: 'skipped_has_data' });
    expect(await table.get(keys.user('uAna'))).toBeDefined();
  });

  it('never touches an email that matches two native users', async () => {
    pool.add({ username: 'native-ana-2', sub: 'sub-native-2', email: EMAIL });
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries).toEqual([{ federatedSub: 'sub-fed', nativeSubs: ['sub-native', 'sub-native-2'], kind: 'ambiguous', action: 'skipped_ambiguous' }]);
    expect(pool.deleted).toEqual([]);
  });

  it('is not a split when either email is unverified, the native user is disabled or already has Google', () => {
    const base = { emailVerified: true, enabled: true, providers: [] as string[] };
    const fed = { ...base, username: 'google_1', sub: 'f', email: EMAIL };
    const native = { ...base, username: 'n', sub: 'n', email: EMAIL };
    expect(findSplits([fed, native])).toHaveLength(1);
    expect(findSplits([{ ...fed, emailVerified: false }, native])).toEqual([]);
    expect(findSplits([fed, { ...native, emailVerified: false }])).toEqual([]);
    expect(findSplits([fed, { ...native, enabled: false }])).toEqual([]);
    expect(findSplits([fed, { ...native, providers: ['Google'] }])).toEqual([]);
  });

  it('a link failure after the delete leaves no federated user, so the next Google sign-in links through Pre Sign-up', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');
    pool.failLink = true;
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries[0]).toMatchObject({ action: 'repaired_link_pending', linkError: 'TooManyRequestsException' });
    expect(report.counts.linkPending).toBe(1);
    // The state Pre Sign-up needs: no google_ user, one eligible native user with that verified email.
    const users = await pool.listUsers();
    expect(users.map((u) => u.username)).toEqual(['native-ana']);
    expect(findSplits(users)).toEqual([]);
    expect(await table.get(keys.cognitoLink('sub-fed'))).toBeUndefined();
  });

  it('keeps emails and names out of the report', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');
    const report = await runSplitCheck({ pool, table, apply: false });
    expect(JSON.stringify(report)).not.toMatch(/@|native-ana|google_/);
  });

  it('applies only when the pool and the table are both the named environment', () => {
    const ok = 'courtmastr-staging';
    expect(() => assertApplyTarget(ok, ok, {})).toThrow(/--env staging/);
    expect(() => assertApplyTarget(ok, ok, { env: 'staging' })).not.toThrow();
    expect(() => assertApplyTarget('courtmastr-prod', ok, { env: 'staging' })).toThrow(/user pool/);
    expect(() => assertApplyTarget(ok, 'courtmastr-prod', { env: 'staging' })).toThrow(/table/);
    expect(() => assertApplyTarget('courtmastr-prod', 'courtmastr-prod', { env: 'prod' })).toThrow(/--confirm-env/);
    expect(() => assertApplyTarget('courtmastr-prod', 'courtmastr-prod', { confirmEnv: 'prod' })).not.toThrow();
    expect(() => assertApplyTarget(ok, ok, { confirmEnv: 'prod' })).toThrow(/not courtmastr-prod/);
    // A bare segment such as "courtmastr" names no environment.
    expect(() => assertApplyTarget(ok, ok, { confirmEnv: 'courtmastr' })).toThrow();
  });

  it('touches nothing when the native user is not in the table (wrong table or endpoint)', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    const otherClient = createFakeDocumentClient();
    await ensureTable(otherClient, 'other');
    const empty = new Table(otherClient, 'other');
    const report = await runSplitCheck({ pool, table: empty, apply: true });
    expect(report.entries[0]).toMatchObject({ action: 'skipped_native_not_in_table', reasons: ['native_not_in_table'] });
    expect(report.counts.nativeNotInTable).toBe(1);
    expect(pool.deleted).toEqual([]);
    expect(pool.links).toEqual([]);
  });

  it('leaves two Google users with one email untouched, and skips a disabled Google user', async () => {
    pool.add({ username: 'google_1', sub: 'sub-fed-1', email: EMAIL });
    pool.add({ username: 'google_2', sub: 'sub-fed-2', email: EMAIL });
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries).toEqual([
      { federatedSub: 'sub-fed-1', nativeSubs: ['sub-native'], otherFederatedSubs: ['sub-fed-2'], kind: 'ambiguous', action: 'skipped_ambiguous' },
      { federatedSub: 'sub-fed-2', nativeSubs: ['sub-native'], otherFederatedSubs: ['sub-fed-1'], kind: 'ambiguous', action: 'skipped_ambiguous' },
    ]);
    expect(pool.deleted).toEqual([]);
    expect(pool.links).toEqual([]);

    const disabled = new FakePool();
    disabled.add({ username: 'native-ana', sub: 'sub-native', email: EMAIL });
    disabled.add({ username: 'google_3', sub: 'sub-fed-3', email: EMAIL, enabled: false });
    expect((await runSplitCheck({ pool: disabled, table, apply: true })).entries).toEqual([]);
  });

  it('stops before Cognito when a row changes between the read and the delete', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');
    const realTransact = table.transactWrite.bind(table);
    table.transactWrite = async (items) => {
      await table.put({ Item: { ...keys.user('uFed'), type: 'User', id: 'uFed', displayName: 'changed', createdAt: '2026-11-01T00:00:00.000Z' } });
      return realTransact(items);
    };
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries[0]).toMatchObject({ action: 'needs_review', reasons: ['rows_changed'] });
    expect(pool.deleted).toEqual([]);
    expect(await table.get(keys.cognitoLink('sub-fed'))).toBeDefined();
  });

  it('stops before Cognito when data appears right after the delete', async () => {
    pool.add({ username: 'google_123', sub: 'sub-fed', email: EMAIL });
    await profile('sub-fed', 'uFed');
    const realTransact = table.transactWrite.bind(table);
    table.transactWrite = async (items) => {
      await realTransact(items);
      // A row written for the old account between the read and the delete is not covered by the transaction.
      await table.put({ Item: { ...keys.cognitoLink('sub-fed'), type: 'CognitoLink', sub: 'sub-fed', userId: 'uFed' } });
    };
    const report = await runSplitCheck({ pool, table, apply: true });
    expect(report.entries[0]).toMatchObject({ action: 'needs_review' });
    expect(report.counts.needsReview).toBe(1);
    expect(pool.deleted).toEqual([]);
  });
});
