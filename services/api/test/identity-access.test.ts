// @vitest-environment node
// E3 operations end to end through the local HTTP shim: tournament staff role/owner rules, org members, platform user
// administration (Cognito `admin` group through the identity directory) and volunteer PIN access.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

const codeOf = (body: unknown): string | undefined => (body as { code?: string } | undefined)?.code;

const auditItems = async (pk: string): Promise<Record<string, unknown>[]> => (await h.scanTable()).filter((i) => i.PK === pk && i.type === 'AuditEntry');

describe('updateTournamentMember: role and owner rules', () => {
  let owner: TestUser;
  let coOrganizer: TestUser;
  let scorekeeper: TestUser;
  let orgId: string;
  let tournamentId: string;

  beforeAll(async () => {
    owner = await h.user('utm-owner');
    coOrganizer = await h.user('utm-co');
    scorekeeper = await h.user('utm-sk');
    orgId = await h.org(owner);
    tournamentId = (await h.tournament(owner, orgId)).id;
    expect((await h.addMember(owner, tournamentId, coOrganizer, 'organizer')).status).toBe(201);
    expect((await h.addMember(owner, tournamentId, scorekeeper, 'scorekeeper')).status).toBe(201);
  });

  const patch = (actor: TestUser, target: TestUser, body: Record<string, unknown>) =>
    h.call<Record<string, unknown>>('PATCH', `/v1/tournaments/${tournamentId}/members/${target.id}`, { token: actor.token, body });

  it('lets an organizer move staff between scorekeeper and checkin, and audits it', async () => {
    const res = await patch(coOrganizer, scorekeeper, { role: 'checkin' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: scorekeeper.id, role: 'checkin', isOwner: false });
    const back = await patch(coOrganizer, scorekeeper, { role: 'scorekeeper' });
    expect(back.body.role).toBe('scorekeeper');
    const audit = await auditItems(`TOURN#${tournamentId}#LOG`);
    expect(audit.filter((a) => a.action === 'tournament_member_update' && a.entityId === scorekeeper.id)).toHaveLength(2);
  });

  it('a co-organizer cannot promote to organizer, demote the creator or grant ownership (403 OWNER_REQUIRED)', async () => {
    const promote = await patch(coOrganizer, scorekeeper, { role: 'organizer' });
    expect(promote.status).toBe(403);
    expect(codeOf(promote.body)).toBe('OWNER_REQUIRED');
    const evict = await patch(coOrganizer, owner, { role: 'checkin' });
    expect(evict.status).toBe(403);
    const unOwn = await patch(coOrganizer, owner, { isOwner: false });
    expect(unOwn.status).toBe(403);
  });

  it('nobody raises their own role or makes themselves owner (403 SELF_ELEVATION)', async () => {
    const self = await patch(scorekeeper, scorekeeper, { role: 'organizer' });
    // A scorekeeper is not an organizer, so authz stops it before the handler.
    expect(self.status).toBe(403);
    const selfOwner = await patch(coOrganizer, coOrganizer, { isOwner: true });
    expect(selfOwner.status).toBe(403);
    expect(codeOf(selfOwner.body)).toBe('SELF_ELEVATION');
  });

  it('rejects owner on a non-organizer (422) and returns the member unchanged for a no-op', async () => {
    const bad = await patch(owner, scorekeeper, { role: 'checkin', isOwner: true });
    expect(bad.status).toBe(422);
    expect(codeOf(bad.body)).toBe('OWNER_REQUIRES_ORGANIZER');
    const noop = await patch(owner, scorekeeper, { role: 'scorekeeper' });
    expect(noop.status).toBe(200);
    expect(noop.body.role).toBe('scorekeeper');
  });

  it('the last owner cannot step down (409 LAST_OWNER); after co-ownership they can', async () => {
    const alone = await patch(owner, owner, { isOwner: false });
    expect(alone.status).toBe(409);
    expect(codeOf(alone.body)).toBe('LAST_OWNER');

    const coOwn = await patch(owner, coOrganizer, { isOwner: true });
    expect(coOwn.status).toBe(200);
    expect(coOwn.body).toMatchObject({ role: 'organizer', isOwner: true });

    const stepDown = await patch(owner, owner, { isOwner: false });
    expect(stepDown.status).toBe(200);
    expect(stepDown.body).toMatchObject({ role: 'organizer', isOwner: false });

    // The remaining owner now cannot drop the flag, and demoting them to staff is also blocked.
    const lastOwner = await patch(coOrganizer, coOrganizer, { role: 'checkin' });
    expect(lastOwner.status).toBe(409);
    expect(codeOf(lastOwner.body)).toBe('LAST_OWNER');
  });

  it('the last organizer cannot be demoted (409 LAST_ORGANIZER), even by a platform admin', async () => {
    const solo = await h.user('utm-solo');
    const soloOrg = await h.org(solo);
    const t = await h.tournament(solo, soloOrg);
    const helper = await h.user('utm-helper');
    expect((await h.addMember(solo, t.id, helper, 'organizer')).status).toBe(201);
    // Make the helper the owner, then the creator gives up ownership: only one owner, two organizers.
    expect((await h.call('PATCH', `/v1/tournaments/${t.id}/members/${helper.id}`, { token: solo.token, body: { isOwner: true } })).status).toBe(200);
    expect((await h.call('PATCH', `/v1/tournaments/${t.id}/members/${solo.id}`, { token: solo.token, body: { isOwner: false } })).status).toBe(200);
    // The creator can step down to staff; now the helper is the last organizer.
    expect((await h.call('PATCH', `/v1/tournaments/${t.id}/members/${solo.id}`, { token: solo.token, body: { role: 'checkin' } })).status).toBe(200);
    const admin = await h.user('utm-admin', { groups: ['admin'] });
    const last = await h.call('PATCH', `/v1/tournaments/${t.id}/members/${helper.id}`, { token: admin.token, body: { role: 'scorekeeper', isOwner: false } });
    expect(last.status).toBe(409);
    expect(['LAST_ORGANIZER', 'LAST_OWNER']).toContain(codeOf(last.body));
  });

  it('returns 404 for a user who is not a member', async () => {
    const outsider = await h.user('utm-outsider');
    expect((await patch(owner, outsider, { role: 'checkin' })).status).toBe(404);
  });
});

describe('addTournamentMember by email (identity directory lookup)', () => {
  it('adds a signed-up user by email, case-insensitively', async () => {
    const owner = await h.user('email-owner');
    const orgId = await h.org(owner);
    const t = await h.tournament(owner, orgId);
    const target = await h.user('email-target');
    const email = `${target.sub}@example.test`.toUpperCase();
    const res = await h.call<{ userId: string; role: string }>('POST', `/v1/tournaments/${t.id}/members`, { token: owner.token, body: { email, role: 'checkin' } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ userId: target.id, role: 'checkin' });
  });

  it('404 for an unknown email, 409 when the email is ambiguous, 404 for a disabled directory user', async () => {
    const owner = await h.user('email-owner2');
    const orgId = await h.org(owner);
    const t = await h.tournament(owner, orgId);
    const add = (email: string) => h.call('POST', `/v1/tournaments/${t.id}/members`, { token: owner.token, body: { email, role: 'checkin' } });

    const unknown = await add('nobody@example.test');
    expect(unknown.status).toBe(404);
    expect(codeOf(unknown.body)).toBe('USER_NOT_FOUND');

    const a = await h.user('email-dup-a');
    h.runtime.identity.upsert({ sub: `${h.prefix}-dup-b`, email: `${a.sub}@example.test` });
    const dup = await add(`${a.sub}@example.test`);
    expect(dup.status).toBe(409);
    expect(codeOf(dup.body)).toBe('EMAIL_AMBIGUOUS');

    const disabled = await h.user('email-disabled');
    h.runtime.identity.upsert({ sub: disabled.sub, email: `${disabled.sub}@example.test`, enabled: false });
    expect((await add(`${disabled.sub}@example.test`)).status).toBe(404);
  });

  it('matches only a verified directory email: an unverified copy is neither a match nor ambiguous (A-01)', async () => {
    const owner = await h.user('email-owner4');
    const orgId = await h.org(owner);
    const t = await h.tournament(owner, orgId);
    const add = (email: string) => h.call<{ userId: string }>('POST', `/v1/tournaments/${t.id}/members`, { token: owner.token, body: { email, role: 'organizer' } });

    const squatter = await h.user('email-squatter');
    h.runtime.identity.upsert({ sub: squatter.sub, email: 'coach@club.example.test', emailVerified: false });
    const unverified = await add('coach@club.example.test');
    expect(unverified.status).toBe(404);
    expect(codeOf(unverified.body)).toBe('USER_NOT_FOUND');
    // For an org, no verified match is a pending invite (spec 06 4.1): only a verified email claim can take it, never this squatter.
    const orgAdd = await h.call('POST', `/v1/orgs/${orgId}/members`, { token: owner.token, body: { email: 'coach@club.example.test', role: 'admin' } });
    expect(orgAdd.status).toBe(202);
    await h.call('GET', '/v1/me', { token: squatter.token });
    const orgMembers = await h.call<{ items: { uid: string }[] }>('GET', `/v1/orgs/${orgId}/members`, { token: owner.token });
    expect(orgMembers.body.items.some((m) => m.uid === squatter.id)).toBe(false);

    const coach = await h.user('email-coach');
    h.runtime.identity.upsert({ sub: coach.sub, email: 'coach@club.example.test', emailVerified: true });
    const verified = await add('coach@club.example.test');
    expect(verified.status).toBe(201);
    expect(verified.body.userId).toBe(coach.id);
  });

  it('a directory user without a profile cannot be added yet (404)', async () => {
    const owner = await h.user('email-owner3');
    const orgId = await h.org(owner);
    const t = await h.tournament(owner, orgId);
    h.runtime.identity.upsert({ sub: `${h.prefix}-noprofile`, email: 'noprofile@example.test' });
    const res = await h.call('POST', `/v1/tournaments/${t.id}/members`, { token: owner.token, body: { email: 'noprofile@example.test', role: 'checkin' } });
    expect(res.status).toBe(404);
  });
});

describe('org members', () => {
  let orgAdmin: TestUser;
  let orgId: string;

  beforeAll(async () => {
    orgAdmin = await h.user('org-admin');
    orgId = await h.org(orgAdmin);
  });

  it('adds, lists, promotes, demotes and removes members, auditing each change in ORG#o#LOG', async () => {
    const member = await h.user('org-member');
    const added = await h.call<{ uid: string; role: string; joinedAt: string; displayName: string }>('POST', `/v1/orgs/${orgId}/members`, {
      token: orgAdmin.token,
      body: { userId: member.id, role: 'organizer' },
    });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ uid: member.id, role: 'organizer', displayName: 'org-member' });

    const duplicate = await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: member.id, role: 'admin' } });
    expect(duplicate.status).toBe(409);

    const list = await h.call<{ items: { uid: string; role: string }[] }>('GET', `/v1/orgs/${orgId}/members`, { token: member.token });
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ uid: orgAdmin.id, role: 'admin' }), expect.objectContaining({ uid: member.id, role: 'organizer' })]));

    // The new organizer can now create tournaments in the org (membership cache invalidated by the write).
    expect((await h.tournament(member, orgId)).id).toBeTruthy();

    const promoted = await h.call<{ role: string }>('PATCH', `/v1/orgs/${orgId}/members/${member.id}`, { token: orgAdmin.token, body: { role: 'admin' } });
    expect(promoted.status).toBe(200);
    expect(promoted.body.role).toBe('admin');
    const demoted = await h.call<{ role: string }>('PATCH', `/v1/orgs/${orgId}/members/${member.id}`, { token: orgAdmin.token, body: { role: 'organizer' } });
    expect(demoted.body.role).toBe('organizer');

    expect((await h.call('DELETE', `/v1/orgs/${orgId}/members/${member.id}`, { token: orgAdmin.token })).status).toBe(204);
    expect((await h.call('GET', `/v1/orgs/${orgId}/members`, { token: member.token })).status).toBe(403);

    const actions = (await auditItems(`ORG#${orgId}#LOG`)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['org_member_add', 'org_member_update', 'org_member_remove']));
  });

  it('an org organizer cannot manage members; nobody adds themselves or changes their own role', async () => {
    const organizer = await h.user('org-organizer');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: organizer.id, role: 'organizer' } });
    const other = await h.user('org-other');
    expect((await h.call('POST', `/v1/orgs/${orgId}/members`, { token: organizer.token, body: { userId: other.id, role: 'organizer' } })).status).toBe(403);
    expect((await h.call('PATCH', `/v1/orgs/${orgId}/members/${organizer.id}`, { token: organizer.token, body: { role: 'admin' } })).status).toBe(403);

    const admin = await h.user('org-platform-admin', { groups: ['admin'] });
    const self = await h.call('POST', `/v1/orgs/${orgId}/members`, { token: admin.token, body: { userId: admin.id, role: 'admin' } });
    expect(self.status).toBe(403);
    expect(codeOf(self.body)).toBe('SELF_ELEVATION');
    const selfRole = await h.call('PATCH', `/v1/orgs/${orgId}/members/${orgAdmin.id}`, { token: orgAdmin.token, body: { role: 'organizer' } });
    expect(selfRole.status).toBe(403);
    expect(codeOf(selfRole.body)).toBe('SELF_ROLE_CHANGE');
  });

  it('a member can leave; the last org admin cannot be demoted or leave (409 LAST_ORG_ADMIN)', async () => {
    const leaver = await h.user('org-leaver');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: leaver.id, role: 'organizer' } });
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/members/${leaver.id}`, { token: leaver.token })).status).toBe(204);
    expect((await auditItems(`ORG#${orgId}#LOG`)).some((a) => a.action === 'org_member_leave' && a.entityId === leaver.id)).toBe(true);

    const leave = await h.call('DELETE', `/v1/orgs/${orgId}/members/${orgAdmin.id}`, { token: orgAdmin.token });
    expect(leave.status).toBe(409);
    expect(codeOf(leave.body)).toBe('LAST_ORG_ADMIN');
    const admin = await h.user('org-platform-admin2', { groups: ['admin'] });
    const demote = await h.call('PATCH', `/v1/orgs/${orgId}/members/${orgAdmin.id}`, { token: admin.token, body: { role: 'organizer' } });
    expect(demote.status).toBe(409);
    expect(codeOf(demote.body)).toBe('LAST_ORG_ADMIN');
  });

  it('adds an org member by email and 404s for an unknown org', async () => {
    const target = await h.user('org-email');
    const res = await h.call<{ uid: string }>('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { email: `${target.sub}@example.test`, role: 'organizer' } });
    expect(res.status).toBe(201);
    expect(res.body.uid).toBe(target.id);
    const admin = await h.user('org-platform-admin3', { groups: ['admin'] });
    expect((await h.call('GET', '/v1/orgs/no-such-org/members', { token: admin.token })).status).toBe(404);
  });
});

describe('platform user administration', () => {
  let admin: TestUser;

  beforeAll(async () => {
    admin = await h.user('pa-admin', { groups: ['admin'] });
  });

  it('grants and removes platform admin through the directory group; refreshed tokens carry it', async () => {
    const target = await h.user('pa-target');
    const grant = await h.call<{ id: string; role: string }>('PUT', `/v1/users/${target.id}/platform-role`, { token: admin.token, body: { role: 'admin', reason: 'ops on-call' } });
    expect(grant.status).toBe(200);
    expect(grant.body.role).toBe('admin');
    expect(await h.runtime.identity.groupsOf(target.sub)).toEqual(['admin']);

    // Their current token predates the change; a refreshed one has the group and reaches platform routes.
    expect((await h.call('GET', '/v1/users', { token: target.token })).status).toBe(403);
    const refreshed = await h.refreshToken(target);
    expect((await h.call('GET', '/v1/users', { token: refreshed })).status).toBe(200);
    const viewed = await h.call<{ role: string; email: string }>('GET', `/v1/users/${target.id}`, { token: admin.token });
    expect(viewed.body.role).toBe('admin');
    expect(viewed.body.email).toBe(`${target.sub}@example.test`);

    const revoke = await h.call<{ role: string }>('PUT', `/v1/users/${target.id}/platform-role`, { token: admin.token, body: { role: 'viewer' } });
    expect(revoke.body.role).toBe('viewer');
    expect(await h.runtime.identity.groupsOf(target.sub)).toEqual([]);
    expect(h.runtime.identity.signOutCount(target.sub)).toBe(1);
    const after = await h.refreshToken(target);
    expect((await h.call('GET', '/v1/users', { token: after })).status).toBe(403);

    const audit = await auditItems('PLATFORM#LOG');
    expect(audit.filter((a) => a.action === 'platform_role_change' && a.entityId === target.id)).toHaveLength(2);
  });

  it('rejects non-platform roles (422) and self-demotion (403); a repeat grant is a no-op', async () => {
    const target = await h.user('pa-target2');
    for (const role of ['organizer', 'scorekeeper', 'player']) {
      const res = await h.call('PUT', `/v1/users/${target.id}/platform-role`, { token: admin.token, body: { role } });
      expect(res.status, role).toBe(422);
      expect(codeOf(res.body)).toBe('ROLE_NOT_ASSIGNABLE');
    }
    const self = await h.call('PUT', `/v1/users/${admin.id}/platform-role`, { token: admin.token, body: { role: 'viewer' } });
    expect(self.status).toBe(403);
    expect(codeOf(self.body)).toBe('SELF_DEMOTION');
    const before = (await auditItems('PLATFORM#LOG')).length;
    expect((await h.call('PUT', `/v1/users/${admin.id}/platform-role`, { token: admin.token, body: { role: 'admin' } })).status).toBe(200);
    expect((await auditItems('PLATFORM#LOG')).length).toBe(before);
    expect((await h.call('PUT', '/v1/users/no-such-user/platform-role', { token: admin.token, body: { role: 'admin' } })).status).toBe(404);
  });

  it('deactivates a user: the directory user is disabled, refresh tokens revoked, sign-in refused', async () => {
    const target = await h.user('pa-deactivate');
    const res = await h.call<{ isActive: boolean; displayName: string }>('PATCH', `/v1/users/${target.id}`, { token: admin.token, body: { isActive: false, displayName: 'Gone' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isActive: false, displayName: 'Gone' });
    expect((await h.runtime.identity.getBySub(target.sub))?.enabled).toBe(false);
    expect(h.runtime.identity.signOutCount(target.sub)).toBe(1);
    expect((await h.call('POST', '/__dev/token', { body: { sub: target.sub } })).status).toBe(403);

    const self = await h.call('PATCH', `/v1/users/${admin.id}`, { token: admin.token, body: { isActive: false } });
    expect(self.status).toBe(403);
    expect(codeOf(self.body)).toBe('SELF_DEACTIVATION');

    const reactivated = await h.call<{ isActive: boolean }>('PATCH', `/v1/users/${target.id}`, { token: admin.token, body: { isActive: true } });
    expect(reactivated.body.isActive).toBe(true);
    expect((await h.runtime.identity.getBySub(target.sub))?.enabled).toBe(true);
  });

  it('lists users with role and q filters; a user can read their own record but not others', async () => {
    const someone = await h.user('pa-listed');
    const all = await h.call<{ items: { id: string; role: string }[] }>('GET', '/v1/users?limit=100', { token: admin.token });
    expect(all.status).toBe(200);
    expect(all.body.items.map((u) => u.id)).toEqual(expect.arrayContaining([admin.id, someone.id]));
    const admins = await h.call<{ items: { id: string; role: string }[] }>('GET', '/v1/users?role=admin&limit=100', { token: admin.token });
    expect(admins.body.items.every((u) => u.role === 'admin')).toBe(true);
    expect(admins.body.items.map((u) => u.id)).toContain(admin.id);
    const q = await h.call<{ items: { id: string }[] }>('GET', '/v1/users?q=pa-listed&limit=100', { token: admin.token });
    expect(q.body.items.map((u) => u.id)).toEqual([someone.id]);

    expect((await h.call('GET', `/v1/users/${someone.id}`, { token: someone.token })).status).toBe(200);
    expect((await h.call('GET', `/v1/users/${admin.id}`, { token: someone.token })).status).toBe(403);
  });

  it('lists each user with the highest access and the orgs it comes from (T-31, T-32)', async () => {
    const clubAdmin = await h.user('pa-club-admin');
    const organizer = await h.user('pa-club-organizer');
    const scorer = await h.user('pa-club-scorer');
    const player = await h.user('pa-club-player');
    const orgId = await h.org(clubAdmin, [{ user: organizer, role: 'organizer' }]);
    const tournamentId = (await h.tournament(clubAdmin, orgId)).id;
    expect((await h.addMember(clubAdmin, tournamentId, scorer, 'scorekeeper')).status).toBe(201);
    const res = await h.call<{ items: { id: string; accessRole: string; orgIds: string[] }[] }>('GET', '/v1/users?limit=100', { token: admin.token });
    const byId = new Map(res.body.items.map((u) => [u.id, u]));
    expect(byId.get(admin.id)?.accessRole).toBe('platform_admin');
    expect(byId.get(clubAdmin.id)).toMatchObject({ accessRole: 'club_admin', orgIds: [orgId] });
    expect(byId.get(organizer.id)).toMatchObject({ accessRole: 'organizer', orgIds: [orgId] });
    expect(byId.get(scorer.id)).toMatchObject({ accessRole: 'scorekeeper', orgIds: [orgId] });
    expect(byId.get(player.id)).toMatchObject({ accessRole: 'player', orgIds: [] });
  });

  it('shows member emails to org admins only, and flags platform admins in the member list (T-34)', async () => {
    const clubAdmin = await h.user('pa-members-admin');
    const organizer = await h.user('pa-members-organizer');
    const orgId = await h.org(clubAdmin, [{ user: organizer, role: 'organizer' }]);
    type Members = { items: { uid: string; email?: string; isPlatformAdmin?: boolean }[] };
    const asAdmin = await h.call<Members>('GET', `/v1/orgs/${orgId}/members`, { token: clubAdmin.token });
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.items.every((m) => typeof m.email === 'string' && m.email.includes('@'))).toBe(true);
    expect(asAdmin.body.items.every((m) => m.isPlatformAdmin === false)).toBe(true);
    const asOrganizer = await h.call<Members>('GET', `/v1/orgs/${orgId}/members`, { token: organizer.token });
    expect(asOrganizer.status).toBe(200);
    expect(asOrganizer.body.items.some((m) => m.email !== undefined)).toBe(false);
  });

  it('serves the platform overview with counters equal to the admin lists (T-30)', async () => {
    const res = await h.call<{ orgs: number; users: number; tournamentsCreatedLast30d: number; activeTournaments: number; activeTournamentList: unknown[] }>(
      'GET',
      '/v1/admin/overview',
      { token: admin.token },
    );
    expect(res.status).toBe(200);
    const orgList = await h.call<{ items: unknown[] }>('GET', '/v1/orgs?limit=100', { token: admin.token });
    const userList = await h.call<{ items: unknown[] }>('GET', '/v1/users?limit=100', { token: admin.token });
    expect(res.body.orgs).toBe(orgList.body.items.length);
    expect(res.body.users).toBe(userList.body.items.length);
    expect(res.body.users).toBeGreaterThan(0);
    expect(res.body.tournamentsCreatedLast30d).toBeGreaterThanOrEqual(0);
    expect(res.body.activeTournaments).toBe(res.body.activeTournamentList.length);
  });
});

describe('volunteer access', () => {
  let owner: TestUser;
  let tournamentId: string;

  beforeAll(async () => {
    owner = await h.user('va-owner');
    const orgId = await h.org(owner);
    tournamentId = (await h.tournament(owner, orgId)).id;
  });

  it('reports PIN status without any secret material', async () => {
    const empty = await h.call<Record<string, Record<string, unknown>>>('GET', `/v1/tournaments/${tournamentId}/volunteer-access`, { token: owner.token });
    expect(empty.status).toBe(200);
    expect(empty.body.scorekeeper).toEqual({ enabled: false, pinRevision: 0, lockedUntil: null });

    await h.setPin(owner, tournamentId, 'scorekeeper', '370914');
    const set = await h.call<Record<string, Record<string, unknown>>>('GET', `/v1/tournaments/${tournamentId}/volunteer-access`, { token: owner.token });
    expect(set.body.scorekeeper).toMatchObject({ enabled: true, pinRevision: 1, updatedBy: owner.id, lockedUntil: null });
    expect(JSON.stringify(set.body)).not.toMatch(/370914|scrypt|pinHash|salt/);
  });

  it('generates a PIN once, never in a replay; rejects weak PINs and pin+generate', async () => {
    const generated = await h.call<{ pin?: string; access: { pinRevision: number } }>('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/checkin`, {
      token: owner.token,
      body: { enabled: true, generate: true },
      headers: { 'idempotency-key': 'b6d1c0b2-1d55-4a5f-9a43-6c0a4e1f2b11' },
    });
    expect(generated.status).toBe(200);
    expect(generated.headers.get('cache-control')).toBe('no-store');
    expect(generated.body.pin).toMatch(/^\d{6,8}$/);
    const replay = await h.call<{ pin?: string }>('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/checkin`, {
      token: owner.token,
      body: { enabled: true, generate: true },
      headers: { 'idempotency-key': 'b6d1c0b2-1d55-4a5f-9a43-6c0a4e1f2b11' },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.body.pin).toBeUndefined();
    // The generated PIN works.
    expect(await h.volunteer(tournamentId, 'checkin', generated.body.pin ?? '')).toMatch(/^cmv1~/);

    for (const pin of ['111111', '123456', '98765432']) {
      const weak = await h.call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/checkin`, { token: owner.token, body: { enabled: true, pin } });
      expect(weak.status, pin).toBe(422);
      expect(codeOf(weak.body)).toBe('PIN_TOO_WEAK');
    }
    const both = await h.call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/checkin`, { token: owner.token, body: { enabled: true, pin: '520873', generate: true } });
    expect(codeOf(both.body)).toBe('PIN_AND_GENERATE');
  });

  it('enabling without a PIN ever set is refused (422 PIN_REQUIRED)', async () => {
    const other = await h.tournament(owner, (await h.org(owner)));
    const res = await h.call('PUT', `/v1/tournaments/${other.id}/volunteer-access/scorekeeper`, { token: owner.token, body: { enabled: true } });
    expect(res.status).toBe(422);
    expect(codeOf(res.body)).toBe('PIN_REQUIRED');
  });

  it('exchanges a PIN for a session, describes it, refreshes it and signs it out', async () => {
    await h.setPin(owner, tournamentId, 'scorekeeper', '370914');
    const issued = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '370914' });
    expect(issued.status).toBe(201);
    expect(issued.headers.get('cache-control')).toBe('no-store');
    const session = issued.body as { sessionToken: string; expiresAtMs: number; refreshableUntilMs: number; pinRevision: number; mode: string };
    expect(session.mode).toBe('staff');
    expect(session.refreshableUntilMs - session.expiresAtMs).toBe(10 * 3600 * 1000);

    const current = await h.call<Record<string, unknown>>('GET', '/v1/volunteer-sessions/current', { token: session.sessionToken });
    expect(current.status).toBe(200);
    expect(current.body).toMatchObject({ tournamentId, role: 'scorekeeper', mode: 'staff', pinRevision: session.pinRevision, expiresAtMs: session.expiresAtMs });
    expect(current.body).not.toHaveProperty('sessionToken');

    h.clock.advance(3600);
    const refreshed = await h.call<{ sessionToken: string; expiresAtMs: number }>('POST', '/v1/volunteer-sessions/current/refresh', { token: session.sessionToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.expiresAtMs).toBeGreaterThan(session.expiresAtMs);
    expect(refreshed.body.sessionToken).not.toBe(session.sessionToken);

    // Past 2 h the original token has expired but the refreshed one still works.
    h.clock.advance(3700);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: session.sessionToken })).status).toBe(401);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: refreshed.body.sessionToken })).status).toBe(200);

    expect((await h.call('DELETE', '/v1/volunteer-sessions/current', { token: refreshed.body.sessionToken })).status).toBe(204);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: refreshed.body.sessionToken })).status).toBe(401);
  });

  it('a session cannot be refreshed past 12 h after issue (422 SESSION_NOT_REFRESHABLE)', async () => {
    let token = await h.volunteer(tournamentId, 'scorekeeper', '370914');
    for (let hour = 0; hour < 10; hour += 1.5) {
      h.clock.advance(5400);
      const res = await h.call<{ sessionToken: string }>('POST', '/v1/volunteer-sessions/current/refresh', { token });
      expect(res.status, `hour ${hour}`).toBe(200);
      token = res.body.sessionToken;
    }
    h.clock.advance(5400);
    const late = await h.call('POST', '/v1/volunteer-sessions/current/refresh', { token });
    expect([401, 422]).toContain(late.status);
  });

  it('PIN rotation, disabling and revocation end every session of the role, and are audited', async () => {
    const a = await h.volunteer(tournamentId, 'scorekeeper', '370914');
    const b = await h.volunteer(tournamentId, 'scorekeeper', '370914', { ip: '198.51.100.11' });
    expect((await h.call('DELETE', `/v1/tournaments/${tournamentId}/volunteer-access/scorekeeper/sessions`, { token: owner.token })).status).toBe(204);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: a })).status).toBe(401);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: b })).status).toBe(401);
    // The PIN is unchanged, so a new exchange works.
    const c = await h.volunteer(tournamentId, 'scorekeeper', '370914');
    await h.setPin(owner, tournamentId, 'scorekeeper', '604281');
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: c })).status).toBe(401);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '370914' })).status).toBe(401);

    const d = await h.volunteer(tournamentId, 'scorekeeper', '604281');
    expect((await h.call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/scorekeeper`, { token: owner.token, body: { enabled: false } })).status).toBe(200);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: d })).status).toBe(401);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '604281' })).status).toBe(401);
    // Re-enabling keeps the stored hash.
    expect((await h.call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/scorekeeper`, { token: owner.token, body: { enabled: true } })).status).toBe(200);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '604281' })).status).toBe(201);

    const actions = (await auditItems(`TOURN#${tournamentId}#LOG`)).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['volunteer_pin_set', 'volunteer_pin_disable', 'volunteer_sessions_revoke']));
  });

  it('kiosk mode needs the checkin role (422) and is reported on the session', async () => {
    await h.setPin(owner, tournamentId, 'checkin', '815302');
    const bad = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '604281', mode: 'kiosk' });
    expect(bad.status).toBe(422);
    expect(codeOf(bad.body)).toBe('KIOSK_REQUIRES_CHECKIN');
    const kiosk = await h.volunteer(tournamentId, 'checkin', '815302', { mode: 'kiosk' });
    const current = await h.call<{ mode: string }>('GET', '/v1/volunteer-sessions/current', { token: kiosk });
    expect(current.body.mode).toBe('kiosk');
  });

  it('a second sign-out of the same session is 401 (the token stops verifying)', async () => {
    const token = await h.volunteer(tournamentId, 'checkin', '815302');
    expect((await h.call('DELETE', '/v1/volunteer-sessions/current', { token })).status).toBe(204);
    expect((await h.call('DELETE', '/v1/volunteer-sessions/current', { token })).status).toBe(401);
  });
});
