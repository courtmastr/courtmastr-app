// @vitest-environment node
// Authz matrix (ADR-001 4.2 rule 6), generated from authz.gen.ts: for every implemented operation and every persona,
// the expected allow/deny is derived from the operation's x-courtmastr-authz `anyOf` and resource, then checked
// through the HTTP shim. Adding a handler without a request fixture here fails the suite, so coverage grows with
// the route registry. Allowed means "not 401/403" (the handler may still answer 404/409/422 on its own rules).
import { OPERATIONS, type AuthzTerm, type OperationAuthz, type OperationId } from '@courtmastr/api-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IMPLEMENTED_OPERATIONS } from '../src/routes.gen';
import { startHarness, type Harness, type TestUser } from './support/harness';

type PersonaName =
  | 'anonymous'
  | 'volunteerToken'
  | 'stranger'
  | 'platformAdmin'
  | 'orgAdmin'
  | 'orgOrganizer'
  | 'otherOrgAdmin'
  | 'tournamentOwner'
  | 'otherTournamentOrganizer'
  | 'scorekeeper'
  | 'checkin';

/** Terms each persona satisfies, relative to the fixture tournament T in org O. */
const PERSONA_TERMS: Record<PersonaName, readonly AuthzTerm[]> = {
  anonymous: [],
  volunteerToken: [],
  stranger: ['authenticated'],
  platformAdmin: ['authenticated', 'platform:admin'],
  orgAdmin: ['authenticated', 'org:admin'],
  orgOrganizer: ['authenticated', 'org:organizer'],
  otherOrgAdmin: ['authenticated'],
  tournamentOwner: ['authenticated', 'tournament:organizer', 'tournament:scorekeeper', 'tournament:checkin'],
  otherTournamentOrganizer: ['authenticated'],
  scorekeeper: ['authenticated', 'tournament:scorekeeper'],
  checkin: ['authenticated', 'tournament:checkin'],
};

interface Fixture {
  readonly tournamentId: string;
  readonly orgId: string;
  readonly users: Record<Exclude<PersonaName, 'anonymous' | 'volunteerToken'>, TestUser>;
}

interface PreparedRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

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
  addTournamentMember: async (f, h) => {
    const target = await h.user(`target-${Math.random().toString(36).slice(2, 10)}`);
    return { method: 'POST', path: `/v1/tournaments/${f.tournamentId}/members`, body: { userId: target.id, role: 'scorekeeper' } };
  },
  removeTournamentMember: async (f, h) => {
    const target = await h.user(`target-${Math.random().toString(36).slice(2, 10)}`);
    const added = await h.addMember(f.users.tournamentOwner, f.tournamentId, target, 'checkin');
    if (added.status !== 201) throw new Error(`fixture member: ${added.status}`);
    return { method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/members/${target.id}` };
  },
};

const operations = OPERATIONS as Record<OperationId, OperationAuthz>;

/** Expected decision from the generated table alone. */
const expectedAllowed = (operationId: OperationId, persona: PersonaName): boolean => {
  const op = operations[operationId];
  const acceptsJwt = op.security.some((schemes) => schemes.includes('cognitoJwt'));
  if (persona === 'anonymous' || persona === 'volunteerToken' || !acceptsJwt) return false;
  const terms = new Set<AuthzTerm>(PERSONA_TERMS[persona]);
  // Tournament roles only count when the resource is the fixture tournament.
  if (!op.authz.resource?.startsWith('tournament:')) {
    for (const t of ['tournament:organizer', 'tournament:scorekeeper', 'tournament:checkin'] as const) terms.delete(t);
  }
  // `self` holds on /me routes for every signed-in persona; fixtures never target the caller elsewhere.
  if (op.path === '/me' || op.path.startsWith('/me/')) terms.add('self');
  return op.authz.anyOf.some((term) => terms.has(term));
};

let h: Harness;
let fixture: Fixture;

beforeAll(async () => {
  h = await startHarness();
  const names = Object.keys(PERSONA_TERMS).filter((p) => p !== 'anonymous' && p !== 'volunteerToken') as (keyof Fixture['users'])[];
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
  const otherOrg = await h.org(users.otherTournamentOrganizer);
  await h.tournament(users.otherTournamentOrganizer, otherOrg);
  fixture = { tournamentId: t.id, orgId, users };
});

afterAll(async () => {
  await h.close();
});

describe('authz matrix (generated from authz.gen.ts)', () => {
  it('has a request fixture for every implemented operation', () => {
    expect(IMPLEMENTED_OPERATIONS.filter((id) => !REQUESTS[id])).toEqual([]);
  });

  for (const operationId of IMPLEMENTED_OPERATIONS) {
    const op = operations[operationId];
    describe(`${operationId} (${op.method} ${op.path}; anyOf ${op.authz.anyOf.join(' | ')})`, () => {
      for (const persona of Object.keys(PERSONA_TERMS) as PersonaName[]) {
        const allowed = expectedAllowed(operationId, persona);
        it(`${persona} -> ${allowed ? 'allow' : 'deny'}`, async () => {
          const build = REQUESTS[operationId];
          if (!build) throw new Error(`no fixture for ${operationId}`);
          const request = await build(fixture, h);
          const token =
            persona === 'anonymous' ? undefined : persona === 'volunteerToken' ? 'vs1.opaque-volunteer-token' : fixture.users[persona].token;
          const res = await h.call(request.method, request.path, { token, body: request.body });
          if (allowed) expect([401, 403], `${persona} ${operationId}: ${JSON.stringify(res.body)}`).not.toContain(res.status);
          else expect(res.status, `${persona} ${operationId}: ${JSON.stringify(res.body)}`).toBe(token ? (persona === 'volunteerToken' ? 401 : 403) : 401);
        });
      }
    });
  }
});
