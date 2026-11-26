// @vitest-environment node
// Authz matrix (ADR-001 4.2 rule 6), generated from authz.gen.ts: for every implemented operation and every persona,
// the expected allow/deny is derived from the operation's security, x-courtmastr-authz `anyOf` and resource, then
// checked through the HTTP shim. Adding a handler without a request fixture here fails the suite, so coverage grows
// with the route registry. Allowed means "not 401/403" (the handler may still answer 404/409/422 on its own rules).
// Volunteer personas get a fresh session through the real PIN exchange for every case, because some operations
// (sign-out, PIN rotation, revocation) end the session they are called with.
import { OPERATIONS, type AuthzTerm, type OperationAuthz, type OperationId } from '@courtmastr/api-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IMPLEMENTED_OPERATIONS } from '../src/routes.gen';
import { startHarness, type Harness, type TestUser } from './support/harness';

type UserPersona =
  | 'stranger'
  | 'platformAdmin'
  | 'orgAdmin'
  | 'orgOrganizer'
  | 'otherOrgAdmin'
  | 'tournamentOwner'
  | 'otherTournamentOrganizer'
  | 'scorekeeper'
  | 'checkin';
type VolunteerPersona = 'volunteerScorekeeper' | 'volunteerCheckin' | 'volunteerKiosk' | 'otherVolunteer';
type PersonaName = 'anonymous' | 'garbageToken' | UserPersona | VolunteerPersona;

/** Terms each persona satisfies, relative to the fixture tournament T in org O. */
const PERSONA_TERMS: Record<PersonaName, readonly AuthzTerm[]> = {
  anonymous: [],
  garbageToken: [],
  stranger: ['authenticated'],
  platformAdmin: ['authenticated', 'platform:admin'],
  orgAdmin: ['authenticated', 'org:admin'],
  orgOrganizer: ['authenticated', 'org:organizer'],
  otherOrgAdmin: ['authenticated'],
  tournamentOwner: ['authenticated', 'tournament:organizer', 'tournament:scorekeeper', 'tournament:checkin'],
  otherTournamentOrganizer: ['authenticated'],
  scorekeeper: ['authenticated', 'tournament:scorekeeper'],
  checkin: ['authenticated', 'tournament:checkin'],
  volunteerScorekeeper: ['volunteer:scorekeeper'],
  volunteerCheckin: ['volunteer:checkin'],
  volunteerKiosk: ['volunteer:kiosk'],
  // A scorekeeper session of another tournament: nothing on T, but it owns its own session routes.
  otherVolunteer: [],
};

const VOLUNTEER_PERSONAS: Record<VolunteerPersona, { role: 'scorekeeper' | 'checkin'; mode: 'staff' | 'kiosk'; own: AuthzTerm; other?: true }> = {
  volunteerScorekeeper: { role: 'scorekeeper', mode: 'staff', own: 'volunteer:scorekeeper' },
  volunteerCheckin: { role: 'checkin', mode: 'staff', own: 'volunteer:checkin' },
  volunteerKiosk: { role: 'checkin', mode: 'kiosk', own: 'volunteer:kiosk' },
  otherVolunteer: { role: 'scorekeeper', mode: 'staff', own: 'volunteer:scorekeeper', other: true },
};
const isVolunteerPersona = (p: PersonaName): p is VolunteerPersona => p in VOLUNTEER_PERSONAS;

const PINS = { scorekeeper: '480315', checkin: '729046', other: '615273' } as const;

interface Fixture {
  readonly tournamentId: string;
  readonly otherTournamentId: string;
  readonly orgId: string;
  readonly users: Record<UserPersona, TestUser>;
}

interface PreparedRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

const fresh = (h: Harness): Promise<TestUser> => h.user(`target-${Math.random().toString(36).slice(2, 10)}`);

/** One valid request per implemented operation. `self` targets are never the calling persona. */
const REQUESTS: Partial<Record<OperationId, (f: Fixture, h: Harness) => Promise<PreparedRequest>>> = {
  getMe: async () => ({ method: 'GET', path: '/v1/me' }),
  createMyProfile: async () => ({ method: 'POST', path: '/v1/me', body: { displayName: 'Matrix' } }),
  updateMyProfile: async () => ({ method: 'PATCH', path: '/v1/me', body: { displayName: 'Matrix' } }),
  listTournaments: async () => ({ method: 'GET', path: '/v1/tournaments' }),
  createTournament: async (f) => ({
    method: 'POST',
    path: '/v1/tournaments',
    body: { name: 'Matrix Cup', format: 'round_robin', startDate: '2026-12-10T09:00:00Z', endDate: '2026-12-11T18:00:00Z', orgId: f.orgId },
  }),
  getTournament: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}` }),
  updateTournament: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}`, body: { description: 'matrix' } }),
  listTournamentMembers: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/members` }),
  addTournamentMember: async (f, h) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/members`, body: { userId: (await fresh(h)).id, role: 'scorekeeper' } }),
  updateTournamentMember: async (f, h) => {
    const target = await fresh(h);
    const added = await h.addMember(f.users.tournamentOwner, f.tournamentId, target, 'checkin');
    if (added.status !== 201) throw new Error(`fixture member: ${added.status}`);
    return { method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/members/${target.id}`, body: { role: 'scorekeeper' } };
  },
  removeTournamentMember: async (f, h) => {
    const target = await fresh(h);
    const added = await h.addMember(f.users.tournamentOwner, f.tournamentId, target, 'checkin');
    if (added.status !== 201) throw new Error(`fixture member: ${added.status}`);
    return { method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/members/${target.id}` };
  },
  listUsers: async () => ({ method: 'GET', path: '/v1/users' }),
  getUser: async (_f, h) => ({ method: 'GET', path: `/v1/users/${(await fresh(h)).id}` }),
  updateUser: async (_f, h) => ({ method: 'PATCH', path: `/v1/users/${(await fresh(h)).id}`, body: { displayName: 'Renamed' } }),
  setUserPlatformRole: async (_f, h) => ({ method: 'PUT', path: `/v1/users/${(await fresh(h)).id}/platform-role`, body: { role: 'viewer' } }),
  getPlatformOverview: async () => ({ method: 'GET', path: '/v1/admin/overview' }),
  listOrgMembers: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/members` }),
  addOrgMember: async (f, h) => ({ method: 'POST', path: `/v1/orgs/${f.orgId}/members`, body: { userId: (await fresh(h)).id, role: 'organizer' } }),
  updateOrgMember: async (f, h) => {
    const target = await fresh(h);
    await h.runtime.deps.repos.memberships.putOrgMember({ orgId: f.orgId, userId: target.id, role: 'organizer', addedBy: f.users.orgAdmin.id, now: h.clock.now().toISOString() });
    return { method: 'PATCH', path: `/v1/orgs/${f.orgId}/members/${target.id}`, body: { role: 'admin' } };
  },
  removeOrgMember: async (f, h) => {
    const target = await fresh(h);
    await h.runtime.deps.repos.memberships.putOrgMember({ orgId: f.orgId, userId: target.id, role: 'organizer', addedBy: f.users.orgAdmin.id, now: h.clock.now().toISOString() });
    return { method: 'DELETE', path: `/v1/orgs/${f.orgId}/members/${target.id}` };
  },
  getVolunteerAccess: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/volunteer-access` }),
  setVolunteerPin: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/volunteer-access/checkin`, body: { enabled: true, pin: PINS.checkin } }),
  revokeVolunteerSessions: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/volunteer-access/scorekeeper/sessions` }),
  getCurrentVolunteerSession: async () => ({ method: 'GET', path: '/v1/volunteer-sessions/current' }),
  endVolunteerSession: async () => ({ method: 'DELETE', path: '/v1/volunteer-sessions/current' }),
  refreshVolunteerSession: async () => ({ method: 'POST', path: '/v1/volunteer-sessions/current/refresh' }),
  issueVolunteerSession: async (f) => ({
    method: 'POST',
    path: '/v1/public/volunteer-sessions',
    body: { tournamentId: f.tournamentId, role: 'scorekeeper', pin: PINS.scorekeeper },
  }),
};

const operations = OPERATIONS as Record<OperationId, OperationAuthz>;

const accepts = (op: OperationAuthz, scheme: 'cognitoJwt' | 'volunteerSession'): boolean => op.security.some((schemes) => schemes.includes(scheme));

/** Expected decision from the generated table alone: 'allow', or the status of the denial (401 or 403). */
const expected = (operationId: OperationId, persona: PersonaName): 'allow' | 401 | 403 => {
  const op = operations[operationId];
  if (op.security.length === 0) return 'allow'; // public: credentials are ignored
  if (persona === 'anonymous' || persona === 'garbageToken') return 401;
  const volunteer = isVolunteerPersona(persona);
  if (!accepts(op, volunteer ? 'volunteerSession' : 'cognitoJwt')) return 401;

  const terms = new Set<AuthzTerm>(PERSONA_TERMS[persona]);
  // Tournament and volunteer roles only count when the resource is the fixture tournament.
  if (!op.authz.resource?.startsWith('tournament:')) {
    for (const t of ['tournament:organizer', 'tournament:scorekeeper', 'tournament:checkin', 'volunteer:scorekeeper', 'volunteer:checkin', 'volunteer:kiosk'] as const) {
      terms.delete(t);
    }
  }
  // Session-scoped routes take their scope from the token: every volunteer owns its session.
  if (volunteer && op.authz.resource === null && op.path.startsWith('/volunteer-sessions/')) terms.add(VOLUNTEER_PERSONAS[persona].own);
  // Kiosk sessions work only on /kiosk/* and their own session routes (SEC-08).
  if (persona === 'volunteerKiosk' && !op.path.includes('/kiosk/') && !op.path.startsWith('/volunteer-sessions/')) terms.delete('volunteer:kiosk');
  // `self` holds on /me routes for every signed-in persona; fixtures never target the caller elsewhere.
  if (!volunteer && (op.path === '/me' || op.path.startsWith('/me/'))) terms.add('self');
  return op.authz.anyOf.some((term) => terms.has(term)) ? 'allow' : 403;
};

let h: Harness;
let fixture: Fixture;

beforeAll(async () => {
  h = await startHarness();
  const names: UserPersona[] = ['stranger', 'platformAdmin', 'orgAdmin', 'orgOrganizer', 'otherOrgAdmin', 'tournamentOwner', 'otherTournamentOrganizer', 'scorekeeper', 'checkin'];
  const users = {} as Fixture['users'];
  for (const name of names) users[name] = await h.user(name, name === 'platformAdmin' ? { groups: ['admin'] } : {});
  const orgId = await h.org(users.orgAdmin, [{ user: users.orgOrganizer, role: 'organizer' }]);
  await h.org(users.otherOrgAdmin);
  const t = await h.tournament(users.orgAdmin, orgId);
  // Hand ownership to the tournamentOwner persona: add as organizer, then the creator (org admin) stays an owner too,
  // which does not matter for the org-admin persona because it is authorized through org:admin anyway.
  const owner = await h.addMember(users.orgAdmin, t.id, users.tournamentOwner, 'organizer');
  if (owner.status !== 201) throw new Error(`owner: ${owner.status}`);
  for (const [user, role] of [
    [users.scorekeeper, 'scorekeeper'],
    [users.checkin, 'checkin'],
  ] as const) {
    const res = await h.addMember(users.orgAdmin, t.id, user, role);
    if (res.status !== 201) throw new Error(`${role}: ${res.status}`);
  }
  await h.setPin(users.orgAdmin, t.id, 'scorekeeper', PINS.scorekeeper);
  await h.setPin(users.orgAdmin, t.id, 'checkin', PINS.checkin);
  const otherOrg = await h.org(users.otherTournamentOrganizer);
  const t2 = await h.tournament(users.otherTournamentOrganizer, otherOrg);
  await h.setPin(users.otherTournamentOrganizer, t2.id, 'scorekeeper', PINS.other);
  fixture = { tournamentId: t.id, otherTournamentId: t2.id, orgId, users };
});

afterAll(async () => {
  await h.close();
});

const tokenFor = async (persona: PersonaName, caseIndex: number): Promise<string | undefined> => {
  if (persona === 'anonymous') return undefined;
  if (persona === 'garbageToken') return 'cmv1~opaque~token';
  if (!isVolunteerPersona(persona)) return fixture.users[persona].token;
  const v = VOLUNTEER_PERSONAS[persona];
  const tournamentId = v.other ? fixture.otherTournamentId : fixture.tournamentId;
  const pin = v.other ? PINS.other : PINS[v.role];
  // A distinct source IP per case keeps the PIN buckets out of the picture.
  return h.volunteer(tournamentId, v.role, pin, { mode: v.mode, ip: `203.0.113.${caseIndex % 250}` });
};

describe('authz matrix (generated from authz.gen.ts)', () => {
  it('has a request fixture for every implemented operation', () => {
    expect(IMPLEMENTED_OPERATIONS.filter((id) => !REQUESTS[id])).toEqual([]);
  });

  let caseIndex = 0;
  for (const operationId of IMPLEMENTED_OPERATIONS) {
    const op = operations[operationId];
    describe(`${operationId} (${op.method} ${op.path}; anyOf ${op.authz.anyOf.join(' | ')})`, () => {
      for (const persona of Object.keys(PERSONA_TERMS) as PersonaName[]) {
        const decision = expected(operationId, persona);
        caseIndex += 1;
        const index = caseIndex;
        it(`${persona} -> ${decision === 'allow' ? 'allow' : `deny ${decision}`}`, async () => {
          const build = REQUESTS[operationId];
          if (!build) throw new Error(`no fixture for ${operationId}`);
          const request = await build(fixture, h);
          const token = await tokenFor(persona, index);
          const res = await h.call(request.method, request.path, { token, body: request.body });
          if (decision === 'allow') expect([401, 403], `${persona} ${operationId}: ${JSON.stringify(res.body)}`).not.toContain(res.status);
          else expect(res.status, `${persona} ${operationId}: ${JSON.stringify(res.body)}`).toBe(decision);
        });
      }
    });
  }
});
