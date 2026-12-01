// @vitest-environment node
// Pending org invites (spec 06 4.1): an email nobody has signed up with becomes an invite that the first sign-in with
// that verified email claims, on GET /me or POST /me.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';

let h: Harness;
let orgAdmin: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  orgAdmin = await h.user('inv-admin');
  orgId = await h.org(orgAdmin);
});

afterAll(async () => {
  await h.close();
});

interface Invite {
  id: string;
  email: string;
  role: string;
  status: string;
  invitedAt: string;
  expiresAt: string;
}
interface MemberPage {
  items: { uid: string; role: string }[];
  pendingInvites?: Invite[];
}

const codeOf = (body: unknown): string | undefined => (body as { code?: string } | undefined)?.code;
const invite = (actor: TestUser, email: string, role = 'organizer', org = orgId) =>
  h.call<Invite>('POST', `/v1/orgs/${org}/members`, { token: actor.token, body: { email, role } });
const members = (actor: TestUser, org = orgId) => h.call<MemberPage>('GET', `/v1/orgs/${org}/members`, { token: actor.token });
/** A token whose verified email claim is `email` (the dev issuer only sets the claim when asked). */
const tokenWithEmail = async (sub: string, email: string): Promise<string> =>
  (await h.call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub, email } })).body.accessToken;
/** First sign-in (POST /me) with a verified email. */
const signUp = async (name: string, email: string): Promise<TestUser> => {
  const sub = `${h.prefix}-${name}`;
  const token = await tokenWithEmail(sub, email);
  const res = await h.call<{ user: { id: string } }>('POST', '/v1/me', { token, body: { displayName: name } });
  expect(res.status).toBe(201);
  return { sub, id: res.body.user.id, token };
};
const roleIn = async (userId: string, org = orgId): Promise<string | undefined> =>
  (await members(orgAdmin, org)).body.items.find((m) => m.uid === userId)?.role;
const adminCount = async (org = orgId): Promise<number> =>
  Number((await h.scanTable()).find((i) => i.PK === `ORG#${org}` && i.SK === 'PROFILE')?.adminCount);
const inviteItems = async (): Promise<Record<string, unknown>[]> => (await h.scanTable()).filter((i) => i.type === 'OrgInvite');

describe('pending org invites', () => {
  it('stores an invite for an unknown email (202) and lists it to org admins only', async () => {
    const res = await invite(orgAdmin, 'New.Coach@Club.Example.test', 'organizer');
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ email: 'new.coach@club.example.test', role: 'organizer', status: 'pending' });
    // expiresAt is whole seconds (the TTL attribute); invitedAt keeps milliseconds.
    expect(Math.abs(Date.parse(res.body.expiresAt) - Date.parse(res.body.invitedAt) - 14 * 24 * 3600 * 1000)).toBeLessThan(1000);

    expect((await members(orgAdmin)).body.pendingInvites?.map((i) => i.email)).toContain('new.coach@club.example.test');
    const organizer = await h.user('inv-organizer');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: organizer.id, role: 'organizer' } });
    const asOrganizer = await members(organizer);
    expect(asOrganizer.status).toBe(200);
    expect(asOrganizer.body.pendingInvites).toBeUndefined();
  });

  it('is claimed on POST /me with that verified email, once, and audited', async () => {
    await invite(orgAdmin, 'first.login@club.example.test', 'organizer');
    const coach = await signUp('inv-first-login', 'first.login@club.example.test');
    expect(await roleIn(coach.id)).toBe('organizer');
    expect((await members(orgAdmin)).body.pendingInvites?.some((i) => i.email === 'first.login@club.example.test')).toBe(false);
    const log = (await h.scanTable()).filter((i) => i.PK === `ORG#${orgId}#LOG` && i.action === 'org_member_add');
    const meta = log.map((i) => i.metadata as Record<string, unknown> | undefined);
    expect(meta.some((m) => m?.pending === true)).toBe(true);
    expect(meta.some((m) => m?.fromInvite === true && m?.claimedBy === coach.id)).toBe(true);
  });

  it('is claimed on GET /me by an existing account that later carries the email', async () => {
    const existing = await h.user('inv-existing');
    expect((await invite(orgAdmin, 'later@club.example.test', 'organizer')).status).toBe(202);
    // A sign-in without an email claim looks nothing up.
    expect((await h.call('GET', '/v1/me', { token: existing.token })).status).toBe(200);
    expect(await roleIn(existing.id)).toBeUndefined();

    const token = await tokenWithEmail(existing.sub, 'later@club.example.test');
    expect((await h.call('GET', '/v1/me', { token })).status).toBe(200);
    expect(await roleIn(existing.id)).toBe('organizer');
  });

  it('grants nothing when the inviter is no longer an org admin, and drops the invite', async () => {
    const coAdmin = await h.user('inv-co-admin');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: coAdmin.id, role: 'admin' } });
    expect((await invite(coAdmin, 'from.demoted@club.example.test', 'admin')).status).toBe(202);
    await h.call('PATCH', `/v1/orgs/${orgId}/members/${coAdmin.id}`, { token: orgAdmin.token, body: { role: 'organizer' } });

    const before = await adminCount();
    const invitee = await signUp('inv-from-demoted', 'from.demoted@club.example.test');
    expect(await roleIn(invitee.id)).toBeUndefined();
    expect(await adminCount()).toBe(before);
    expect((await inviteItems()).some((i) => i.email === 'from.demoted@club.example.test')).toBe(false);
  });

  it('grants nothing when the inviter was removed from the org', async () => {
    const leaving = await h.user('inv-leaving-admin');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: leaving.id, role: 'admin' } });
    expect((await invite(leaving, 'from.removed@club.example.test', 'admin')).status).toBe(202);
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/members/${leaving.id}`, { token: orgAdmin.token })).status).toBe(204);
    const invitee = await signUp('inv-from-removed', 'from.removed@club.example.test');
    expect(await roleIn(invitee.id)).toBeUndefined();
    expect((await inviteItems()).some((i) => i.email === 'from.removed@club.example.test')).toBe(false);
  });

  it('honours an invite from a platform admin who is not an org member', async () => {
    const platform = await h.user('inv-platform', { groups: ['admin'] });
    expect((await invite(platform, 'from.platform@club.example.test', 'admin')).status).toBe(202);
    const invitee = await signUp('inv-from-platform', 'from.platform@club.example.test');
    expect(await roleIn(invitee.id)).toBe('admin');
  });

  it('keeps an existing member’s role and drops the invite', async () => {
    const member = await h.user('inv-member');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: member.id, role: 'organizer' } });
    await invite(orgAdmin, 'member.alias@club.example.test', 'admin');
    const before = await adminCount();
    await h.call('GET', '/v1/me', { token: await tokenWithEmail(member.sub, 'member.alias@club.example.test') });
    expect(await roleIn(member.id)).toBe('organizer');
    expect(await adminCount()).toBe(before);
    expect((await inviteItems()).some((i) => i.email === 'member.alias@club.example.test')).toBe(false);
  });

  it('moves adminCount once under two concurrent claims of an admin invite', async () => {
    const user = await h.user('inv-race');
    await invite(orgAdmin, 'race@club.example.test', 'admin');
    const before = await adminCount();
    const token = await tokenWithEmail(user.sub, 'race@club.example.test');
    const results = await Promise.all([h.call('GET', '/v1/me', { token }), h.call('GET', '/v1/me', { token })]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await roleIn(user.id)).toBe('admin');
    expect(await adminCount()).toBe(before + 1);
  });

  it('re-inviting replaces the role and resets the expiry; an ambiguous email stays 409', async () => {
    const first = await invite(orgAdmin, 'again@club.example.test', 'organizer');
    h.clock.advance(3600);
    const second = await invite(orgAdmin, 'again@club.example.test', 'admin');
    expect(second.status).toBe(202);
    expect(second.body.role).toBe('admin');
    expect(Date.parse(second.body.expiresAt)).toBeGreaterThan(Date.parse(first.body.expiresAt));
    expect((await members(orgAdmin)).body.pendingInvites?.filter((i) => i.email === 'again@club.example.test')).toHaveLength(1);

    const a = await h.user('inv-dup-a');
    h.runtime.identity.upsert({ sub: a.sub, email: 'shared@club.example.test', emailVerified: true });
    h.runtime.identity.upsert({ sub: `${h.prefix}-inv-dup-b`, email: 'shared@club.example.test', emailVerified: true });
    const ambiguous = await invite(orgAdmin, 'shared@club.example.test');
    expect(ambiguous.status).toBe(409);
    expect(codeOf(ambiguous.body)).toBe('EMAIL_AMBIGUOUS');
  });

  it('removes by invite id (org admins only)', async () => {
    const created = await invite(orgAdmin, 'remove.me@club.example.test');
    const organizer = await h.user('inv-remover');
    await h.call('POST', `/v1/orgs/${orgId}/members`, { token: orgAdmin.token, body: { userId: organizer.id, role: 'organizer' } });
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/member-invites/${created.body.id}`, { token: organizer.token })).status).toBe(403);
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/member-invites/${created.body.id}`, { token: orgAdmin.token })).status).toBe(204);
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/member-invites/${created.body.id}`, { token: orgAdmin.token })).status).toBe(404);
    expect((await members(orgAdmin)).body.pendingInvites?.some((i) => i.id === created.body.id)).toBe(false);
    // Removed means removed: a later sign-in with the email gets nothing.
    const late = await signUp('inv-removed', 'remove.me@club.example.test');
    expect(await roleIn(late.id)).toBeUndefined();
  });

  it('an org admin cannot remove another org’s invite', async () => {
    const created = await invite(orgAdmin, 'cross.org@club.example.test');
    const otherAdmin = await h.user('inv-cross-admin');
    const otherOrg = await h.org(otherAdmin);
    expect((await h.call('DELETE', `/v1/orgs/${otherOrg}/member-invites/${created.body.id}`, { token: otherAdmin.token })).status).toBe(404);
    expect((await h.call('DELETE', `/v1/orgs/${orgId}/member-invites/${created.body.id}`, { token: otherAdmin.token })).status).toBe(403);
    expect((await members(orgAdmin)).body.pendingInvites?.some((i) => i.id === created.body.id)).toBe(true);
  });

  it('an invite for one org never grants another', async () => {
    const otherAdmin = await h.user('inv-other-admin');
    const otherOrg = await h.org(otherAdmin);
    await invite(otherAdmin, 'other.org@club.example.test', 'admin', otherOrg);
    const invitee = await signUp('inv-other-org', 'other.org@club.example.test');
    expect(await roleIn(invitee.id)).toBeUndefined();
    expect((await members(otherAdmin, otherOrg)).body.items.find((m) => m.uid === invitee.id)?.role).toBe('admin');
  });

  it('caps an org at 50 live invites; re-inviting a listed email still works', async () => {
    const capAdmin = await h.user('inv-cap-admin');
    const capOrg = await h.org(capAdmin);
    for (let n = 0; n < 50; n += 1) expect((await invite(capAdmin, `cap${n}@club.example.test`, 'organizer', capOrg)).status).toBe(202);
    const over = await invite(capAdmin, 'cap50@club.example.test', 'organizer', capOrg);
    expect(over.status).toBe(409);
    expect(codeOf(over.body)).toBe('TOO_MANY_PENDING_INVITES');
    expect((await invite(capAdmin, 'cap7@club.example.test', 'admin', capOrg)).status).toBe(202);
  });

  it('the cap is soft: two concurrent invites at 49 can both land', async () => {
    const raceAdmin = await h.user('inv-cap-race-admin');
    const raceOrg = await h.org(raceAdmin);
    for (let n = 0; n < 49; n += 1) await invite(raceAdmin, `race${n}@club.example.test`, 'organizer', raceOrg);
    const both = await Promise.all([invite(raceAdmin, 'race-a@club.example.test', 'organizer', raceOrg), invite(raceAdmin, 'race-b@club.example.test', 'organizer', raceOrg)]);
    expect(both.every((r) => r.status === 202 || codeOf(r.body) === 'TOO_MANY_PENDING_INVITES')).toBe(true);
    const live = (await members(raceAdmin, raceOrg)).body.pendingInvites ?? [];
    expect(live.length).toBeGreaterThanOrEqual(50);
    expect(live.length).toBeLessThanOrEqual(51);
  });
});

describe('expired invites', () => {
  let eh: Harness;
  afterAll(async () => {
    await eh?.close();
  });

  it('are ignored while the item still exists (TTL deletes late)', async () => {
    eh = await startHarness();
    const admin = await eh.user('exp-admin');
    const org = await eh.org(admin);
    expect((await eh.call('POST', `/v1/orgs/${org}/members`, { token: admin.token, body: { email: 'late.joiner@club.example.test', role: 'organizer' } })).status).toBe(202);
    eh.clock.advance(15 * 24 * 3600);

    const sub = `${eh.prefix}-exp-joiner`;
    const token = (await eh.call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub, email: 'late.joiner@club.example.test' } })).body.accessToken;
    const me = await eh.call<{ user: { id: string } }>('POST', '/v1/me', { token, body: { displayName: 'late' } });
    expect(me.status).toBe(201);
    const adminToken = await eh.refreshToken(admin);
    const page = await eh.call<MemberPage>('GET', `/v1/orgs/${org}/members`, { token: adminToken });
    expect(page.body.items.some((m) => m.uid === me.body.user.id)).toBe(false);
    expect(page.body.pendingInvites).toEqual([]);
    expect((await eh.scanTable()).some((i) => i.type === 'OrgInvite')).toBe(true);
  });
});
