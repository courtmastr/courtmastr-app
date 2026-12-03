// @vitest-environment node
// DELETE /me (store-required account deletion, "account only, keep results"): the sign-in, the USER#u partition and
// staff roles go; the claimed player and roster entries are unlinked but kept; a last owner / last admin / platform
// admin is refused before anything changes; the request must carry confirm = DELETE.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import { InMemoryIdentityDirectory } from '../src/identity/directory';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { expectStatus } from './support/workspace';

interface Problem {
  readonly code: string;
  readonly blockers?: { kind: string; id: string; reason: string }[];
}

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('del-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const deleteMe = (user: TestUser, confirm = 'DELETE') => h.call<Problem>('DELETE', '/v1/me', { token: user.token, body: { confirm } });

const partition = async (userId: string) =>
  h.runtime.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.userPartition(userId) } });

describe('DELETE /me', () => {
  it('needs confirm = DELETE', async () => {
    const user = await h.user('del-unconfirmed');
    expect(expectStatus(await deleteMe(user, 'delete'), 422).body.code).toBe('CONFIRMATION_REQUIRED');
    expect(await h.runtime.deps.repos.users.exists(user.id)).toBe(true);
  });

  it('erases the sign-in and USER#u, drops staff roles, and unlinks the player and roster entry but keeps them', async () => {
    const user = await h.user('del-player');
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.addMember(owner, t, user, 'scorekeeper'), 201);
    const now = h.clock.now().toISOString();
    const table = h.runtime.deps.table;
    await table.put({ Item: { ...keys.globalPlayer('gp-del'), type: 'GlobalPlayer', id: 'gp-del', firstName: 'Del', lastName: 'Player', userId: user.id, isVerified: true, isActive: true, identityStatus: 'active', createdBy: owner.id, ver: 1, createdAt: now, updatedAt: now } });
    await table.put({ Item: { ...keys.userPlayerLink(user.id, 'gp-del'), type: 'UserPlayerLink', userId: user.id, playerId: 'gp-del', linkedAt: now } });
    await table.update({ Key: keys.globalPlayer('gp-del'), UpdateExpression: 'SET emailClaim = :e', ExpressionAttributeValues: { ':e': 'del-player@example.com' } });
    await table.put({ Item: { ...keys.globalPlayerContact('gp-del'), type: 'GlobalPlayerContact', email: 'del-player@example.com', phone: '+15550100' } });
    await table.put({ Item: { ...keys.emailClaim('del-player@example.com'), type: 'EmailClaim', playerId: 'gp-del' } });
    await table.put({ Item: { ...keys.player(t, 'tp-del'), type: 'TournamentPlayer', id: 'tp-del', firstName: 'Del', lastName: 'Player', userId: user.id } });
    await table.put({ Item: { ...keys.userTournamentPlayer(user.id, t, 'tp-del'), type: 'UserTournamentPlayer', userId: user.id, tournamentId: t, playerId: 'tp-del', linkedAt: now } });
    expectStatus(await h.call('PUT', '/v1/me/devices/del-phone', { token: user.token, body: { platform: 'android', pushToken: 'abcdef123456' } }), 201);
    expect((await partition(user.id)).length).toBeGreaterThan(3);
    const identity = h.runtime.identity as InMemoryIdentityDirectory;
    identity.upsert({ sub: user.sub, email: 'del-player@example.com' });

    expectStatus(await deleteMe(user), 204);

    expect(await partition(user.id)).toEqual([]);
    const link = await table.get(keys.cognitoLink(user.sub));
    expect(link?.userId).toBeUndefined();
    expect(link).toMatchObject({ deletedUserId: user.id });
    expect(typeof link?.expiresAt).toBe('number');
    expect(await table.get(keys.deletedUser(user.id))).toMatchObject({ type: 'DeletedUser' });
    expect(identity.isKnown(user.sub)).toBe(false);
    expect(await h.runtime.deps.repos.memberships.getTournamentMember(t, user.id)).toBeNull();
    const gp = await table.get(keys.globalPlayer('gp-del'));
    expect(gp).toMatchObject({ firstName: 'Del', isVerified: false, ver: 2 });
    expect(gp?.userId).toBeUndefined();
    expect(gp?.emailClaim).toBeUndefined();
    expect(await table.get(keys.globalPlayerContact('gp-del'))).toBeUndefined();
    expect(await table.get(keys.emailClaim('del-player@example.com'))).toBeUndefined();
    const rosterEntry = await table.get(keys.player(t, 'tp-del'));
    expect(rosterEntry).toMatchObject({ firstName: 'Del' });
    expect(rosterEntry?.userId).toBeUndefined();
    // The still-valid token cannot rebuild the account or write into the erased partition.
    expect(expectStatus(await h.call<Problem>('POST', '/v1/me', { token: user.token, body: { displayName: 'Back' } }), 403).body.code).toBe('ACCOUNT_DELETED');
    expectStatus(await h.call('PUT', '/v1/me/devices/del-phone-2', { token: user.token, body: { platform: 'android', pushToken: 'abcdef123456' } }), 403);
    expect(await partition(user.id)).toEqual([]);
    // A retry (same, still unexpired token) finds nothing left to do.
    expectStatus(await deleteMe(user), 204);
  });

  it('refuses to rebuild a deleted user id from a new sign-in with the same legacy uid (Migrate User)', async () => {
    const user = await h.user('del-migrated');
    expectStatus(await deleteMe(user), 204);
    await h.runtime.deps.table.put({ Item: { ...keys.cognitoLink('del-migrated-new-sub'), type: 'CognitoLink', sub: 'del-migrated-new-sub', userId: user.id } });
    const fresh = await h.token('del-migrated-new-sub');
    expect(expectStatus(await h.call<Problem>('POST', '/v1/me', { token: fresh, body: { displayName: 'Back' } }), 403).body.code).toBe('ACCOUNT_DELETED');
    expect(await h.runtime.deps.repos.users.exists(user.id)).toBe(false);
  });

  it('refuses the last owner of a tournament and the last org admin, and changes nothing', async () => {
    const soloOwner = await h.user('del-solo');
    const soloOrg = await h.org(soloOwner);
    const t = (await h.tournament(soloOwner, soloOrg)).id;
    const res = expectStatus(await deleteMe(soloOwner), 409).body;
    expect(res.code).toBe('ACCOUNT_HOLDS_LAST_ROLE');
    expect(res.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'tournament', id: t, reason: 'last_owner' }),
      expect.objectContaining({ kind: 'org', id: soloOrg, reason: 'last_admin' }),
    ]));
    expect(await h.runtime.deps.repos.users.exists(soloOwner.id)).toBe(true);
    expect(await h.runtime.deps.repos.memberships.getTournamentMember(t, soloOwner.id)).not.toBeNull();
  });

  it('lets a co-organizer go and keeps the tournament with its other organizer', async () => {
    const co = await h.user('del-co');
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.addMember(owner, t, co, 'organizer'), 201);
    expectStatus(await deleteMe(co), 204);
    expect(await h.runtime.deps.repos.memberships.getTournamentMember(t, co.id)).toBeNull();
    expect(await h.runtime.deps.repos.memberships.getTournamentMember(t, owner.id)).not.toBeNull();
  });

  it('refuses a platform admin', async () => {
    const admin = await h.user('del-admin', { groups: ['admin'] });
    expect(expectStatus(await deleteMe(admin), 409).body.code).toBe('PLATFORM_ADMIN');
  });
});
