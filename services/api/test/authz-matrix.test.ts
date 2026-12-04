// @vitest-environment node
// Authz matrix (ADR-001 4.2 rule 6), generated from authz.gen.ts: for every implemented operation and every persona,
// the expected allow/deny is derived from the operation's security, x-courtmastr-authz `anyOf` and resource, then
// checked through the HTTP shim. Adding a handler without a request fixture here fails the suite, so coverage grows
// with the route registry. Allowed means "not 401/403" (the handler may still answer 404/409/422 on its own rules).
// Volunteer personas get a fresh session through the real PIN exchange for every case, because some operations
// (sign-out, PIN rotation, revocation) end the session they are called with.
// Partner personas (INT-02) call with a partner API key: `partnerRead`, `partnerSync` and `partnerManage` belong to the fixture
// org O, `otherPartner` is a manage key of another org. A partner key is 401 wherever `partnerKey` is not a listed scheme.
import { OPERATIONS, type AuthzTerm, type OperationAuthz, type OperationId } from '@courtmastr/api-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IMPLEMENTED_OPERATIONS } from '../src/routes.gen';
import { keys } from '../src/data/keys';
import { transaction } from '../src/data/transaction';
import { mergeRequestItem } from '../src/workspace/merge-requests';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { createCategory, createCourt, createPlayer, generate, workspace } from './support/workspace';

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
type PartnerPersona = 'partnerRead' | 'partnerSync' | 'partnerManage' | 'otherPartner';
type PersonaName = 'anonymous' | 'garbageToken' | UserPersona | VolunteerPersona | PartnerPersona;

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
  partnerRead: ['partner:read'],
  partnerSync: ['partner:read', 'partner:sync'],
  partnerManage: ['partner:read', 'partner:sync', 'partner:manage'],
  // A manage key of another org: nothing on O or T.
  otherPartner: [],
};

const VOLUNTEER_PERSONAS: Record<VolunteerPersona, { role: 'scorekeeper' | 'checkin'; mode: 'staff' | 'kiosk'; own: AuthzTerm; other?: true }> = {
  volunteerScorekeeper: { role: 'scorekeeper', mode: 'staff', own: 'volunteer:scorekeeper' },
  volunteerCheckin: { role: 'checkin', mode: 'staff', own: 'volunteer:checkin' },
  volunteerKiosk: { role: 'checkin', mode: 'kiosk', own: 'volunteer:kiosk' },
  otherVolunteer: { role: 'scorekeeper', mode: 'staff', own: 'volunteer:scorekeeper', other: true },
};
const isVolunteerPersona = (p: PersonaName): p is VolunteerPersona => p in VOLUNTEER_PERSONAS;
const PARTNER_PERSONAS: readonly PartnerPersona[] = ['partnerRead', 'partnerSync', 'partnerManage', 'otherPartner'];
const isPartnerPersona = (p: PersonaName): p is PartnerPersona => (PARTNER_PERSONAS as readonly string[]).includes(p);

const PINS = { scorekeeper: '480315', checkin: '729046', other: '615273' } as const;

interface Fixture {
  readonly tournamentId: string;
  readonly otherTournamentId: string;
  readonly orgId: string;
  readonly users: Record<UserPersona, TestUser>;
  /** Partner API keys: read and write keys of O, and a write key of another org. */
  readonly partnerKeys: Record<PartnerPersona, string>;
  /** E6 resources on T: a two-player category with a generated bracket (one match), a court and a registration. */
  readonly categoryId: string;
  readonly matchId: string;
  readonly courtId: string;
  readonly registrationIds: string[];
}

interface PreparedRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

const fresh = (h: Harness): Promise<TestUser> => h.user(`target-${Math.random().toString(36).slice(2, 10)}`);

let courtCounter = 100;
/** A fresh court on T (destructive court cases must not touch the shared fixture court). */
const matrixCourt = async (f: Fixture, h: Harness): Promise<string> => {
  courtCounter += 1;
  return createCourt(h, f.users.tournamentOwner, f.tournamentId, courtCounter);
};

/** A fresh venue of O with one court (venue cases must not touch each other's courts). */
const matrixVenue = async (f: Fixture, h: Harness): Promise<{ venueId: string; courtId: string }> => {
  courtCounter += 1;
  const venue = await h.call<{ id: string }>('POST', `/v1/orgs/${f.orgId}/venues`, { token: f.users.orgAdmin.token, body: { name: `Matrix venue ${courtCounter}` } });
  if (venue.status !== 201) throw new Error(`fixture venue: ${venue.status}`);
  const court = await h.call<{ id: string }>('POST', `/v1/orgs/${f.orgId}/venues/${venue.body.id}/courts`, { token: f.users.orgAdmin.token, body: { name: 'Matrix court', number: 1 } });
  if (court.status !== 201) throw new Error(`fixture venue court: ${court.status}`);
  return { venueId: venue.body.id, courtId: court.body.id };
};

let spareOrgId: Promise<string> | null = null;
/** A second org for the suspension cases: suspending O itself would make it read-only for every later case. */
const spareOrg = (f: Fixture, h: Harness): Promise<string> => (spareOrgId ??= h.org(f.users.orgAdmin));

let playerCounter = 0;
/** A fresh global player linked to no user. */
const globalPlayer = async (f: Fixture, h: Harness): Promise<string> => {
  playerCounter += 1;
  const res = await h.call<{ id: string }>('POST', '/v1/players', {
    token: f.users.orgAdmin.token,
    body: { firstName: 'Matrix', lastName: `Global${playerCounter}`, email: `matrix-${playerCounter}@example.test` },
  });
  if (res.status !== 201) throw new Error(`fixture player: ${res.status}`);
  return res.body.id;
};

/** An upload created by a fresh user (so `self` never holds for the calling persona). */
const foreignUpload = async (h: Harness): Promise<string> => {
  const owner = await fresh(h);
  const res = await h.call<{ uploadId: string }>('POST', '/v1/uploads', { token: owner.token, body: { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 64 } });
  if (res.status !== 201) throw new Error(`fixture upload: ${res.status}`);
  return res.body.uploadId;
};

let registrationCounter = 0;
/** A fresh pending registration on T whose player is linked to no user (so `self` never holds). */
const matrixRegistration = async (f: Fixture, h: Harness): Promise<string> => {
  registrationCounter += 1;
  const owner = f.users.tournamentOwner;
  const playerId = await createPlayer(h, owner, f.tournamentId, `MatrixReg${registrationCounter}`);
  const res = await h.call<{ id: string }>('POST', `/v1/tournaments/${f.tournamentId}/registrations`, {
    token: owner.token,
    body: { categoryId: f.categoryId, participantType: 'player', playerId },
  });
  if (res.status !== 201) throw new Error(`fixture registration: ${res.status}`);
  return res.body.id;
};

/** An operation record created by a fresh user (on T when `tournamentId` is given). */
const foreignOperation = async (h: Harness, tournamentId?: string): Promise<string> => {
  const creator = await fresh(h);
  const id = uuid();
  const now = h.clock.now().toISOString();
  await transaction(h.runtime.deps.table)
    .put({ ...keys.operation(id), type: 'Operation', id, operationType: 'registration_import', status: 'succeeded', tournamentId: tournamentId ?? null, createdBy: creator.id, createdAt: now, updatedAt: now })
    .commit();
  return id;
};

/** A pending merge request filed by a fresh user between two fresh global players (written directly). */
const foreignMergeRequest = async (f: Fixture, h: Harness): Promise<string> => {
  const requester = await fresh(h);
  const id = uuid();
  const now = h.clock.now().toISOString();
  const [sourcePlayerId, targetPlayerId] = [await globalPlayer(f, h), await globalPlayer(f, h)];
  await transaction(h.runtime.deps.table)
    .put(mergeRequestItem({ id, sourcePlayerId, targetPlayerId, requestedBy: requester.id, requestedByRole: 'player', status: 'pending', conflictingUserIds: false, ver: 1, createdAt: now, updatedAt: now }))
    .commit();
  return id;
};

/** One valid request per implemented operation. `self` targets are never the calling persona. */
const REQUESTS: Partial<Record<OperationId, (f: Fixture, h: Harness) => Promise<PreparedRequest>>> = {
  getMe: async () => ({ method: 'GET', path: '/v1/me' }),
  createMyProfile: async () => ({ method: 'POST', path: '/v1/me', body: { displayName: 'Matrix' } }),
  updateMyProfile: async () => ({ method: 'PATCH', path: '/v1/me', body: { displayName: 'Matrix' } }),
  // Never confirmed here: an allowed persona gets 422 CONFIRMATION_REQUIRED, so the fixture users survive.
  deleteMyAccount: async () => ({ method: 'DELETE', path: '/v1/me', body: { confirm: 'matrix' } }),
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
  listPlatformOrgPlayers: async () => ({ method: 'GET', path: '/v1/admin/org-players' }),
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
  removeOrgMemberInvite: async (f) => ({ method: 'DELETE', path: `/v1/orgs/${f.orgId}/member-invites/no-invite` }),
  // ---- INT-01: partner credentials (org admins only; rotate and revoke name a credential that does not exist)
  listPartnerCredentials: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/partner-credentials` }),
  createPartnerCredential: async (f) => ({ method: 'POST', path: `/v1/orgs/${f.orgId}/partner-credentials`, body: { name: 'Matrix partner', scope: 'read' } }),
  rotatePartnerCredential: async (f) => ({ method: 'POST', path: `/v1/orgs/${f.orgId}/partner-credentials/no-credential/rotate` }),
  revokePartnerCredential: async (f) => ({ method: 'DELETE', path: `/v1/orgs/${f.orgId}/partner-credentials/no-credential` }),
  getPartnerCredentialUsage: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/partner-credentials/no-credential/usage` }),
  // ---- INT-03 / INT-05: external IDs and the member sync (a ref that names nothing is 404; the sync is a dry run)
  listOrgEvents: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/events` }),
  listExternalRefs: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/external-refs?entityType=tournament` }),
  resolveExternalRef: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/external-refs/tournament/matrix/no-such-ref` }),
  upsertOrgPlayers: async (f) => ({
    method: 'POST',
    path: `/v1/orgs/${f.orgId}/players/upserts`,
    body: { dryRun: true, players: [{ externalRef: { system: 'matrix', externalId: 'm-1' }, firstName: 'Matrix', lastName: 'Member', email: 'matrix.member@example.test' }] },
  }),
  getVolunteerAccess: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/volunteer-access` }),
  setVolunteerPin: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/volunteer-access/checkin`, body: { enabled: true, pin: PINS.checkin } }),
  revokeVolunteerSessions: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/volunteer-access/scorekeeper/sessions` }),
  getCurrentVolunteerSession: async () => ({ method: 'GET', path: '/v1/volunteer-sessions/current' }),
  endVolunteerSession: async () => ({ method: 'DELETE', path: '/v1/volunteer-sessions/current' }),
  refreshVolunteerSession: async () => ({ method: 'POST', path: '/v1/volunteer-sessions/current/refresh' }),
  // ---- E6: categories, roster, courts
  createCategory: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/categories`,
    body: { name: 'Matrix MS', type: 'singles', gender: 'men', ageGroup: 'open', format: 'single_elimination' },
  }),
  listCategories: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories` }),
  getCategory: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}` }),
  createTournamentPlayer: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/players`, body: { firstName: 'Matrix', lastName: 'Player' } }),
  createRegistration: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/registrations`, body: { categoryId: f.categoryId, participantType: 'player', playerId: 'no-such-player' } }),
  listRegistrations: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/registrations` }),
  createCourt: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/courts`, body: { name: 'Matrix court', number: 99 } }),
  listCourts: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/courts` }),
  getCourt: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}` }),
  releaseCourt: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}/release` }),
  // ---- E6: brackets and levels (deleteBracket gets its own category per case; the rest share the fixture category)
  generateBracket: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/bracket`, body: {} }),
  getBracket: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/bracket` }),
  deleteBracket: async (f, h) => {
    const ws = await workspace(h, f.users.tournamentOwner, f.tournamentId, 2);
    await generate(h, f.users.tournamentOwner, ws);
    return { method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/categories/${ws.categoryId}/bracket` };
  },
  regeneratePools: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/bracket/pools/regenerate`, body: {} }),
  previewPoolCut: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/pool-cut` }),
  generateEliminationFromPool: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/elimination`,
    body: { qualifierCutMode: 'global_top_n', qualifierCount: 2 },
  }),
  deleteEliminationStage: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/elimination` }),
  listLevels: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/levels` }),
  generateLevels: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/levels`,
    body: { mode: 'global_bands', levelCount: 1, levelNames: ['Gold'], dryRun: true },
  }),
  generateLevelBracket: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/levels/no-level/bracket`, body: {} }),
  getLevelBracket: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/levels/no-level/bracket` }),
  deleteLevelBracket: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/levels/no-level/bracket` }),
  // ---- E6: matches (one shared match; allowed callers may meet 404/409/412/422 after earlier cases changed it)
  getMatch: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}` }),
  listMatches: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/matches` }),
  listCategoryMatches: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/matches` }),
  listMatchRevisions: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/revisions` }),
  assignMatchCourt: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/court-assignment`, body: { courtId: f.courtId } }),
  unassignMatchCourt: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/court-assignment` }),
  startMatch: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/start`, body: {} }),
  scorePoint: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/points`, body: { seq: 1, side: 'participant1', delta: 1, gameNumber: 1 } }),
  completeGame: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/games/complete`, body: { gameNumber: 1 } }),
  replaceMatchScores: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/scores`, body: { scores: [{ gameNumber: 1, score1: 1, score2: 0 }] } }),
  completeMatch: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/complete`, body: {} }),
  recordWalkover: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/walkover`, body: { winnerId: f.registrationIds[0], reason: 'other' } }),
  correctMatchResult: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/corrections`,
    body: { scores: [{ gameNumber: 1, score1: 21, score2: 0 }, { gameNumber: 2, score1: 21, score2: 0 }], reason: 'matrix check' },
  }),
  resetMatch: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/reset`, body: { reason: 'matrix check' } }),
  generateSchedule: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/schedule`,
    body: { categoryIds: [f.categoryId], courtIds: [f.courtId], startTime: '2026-12-05T09:00:00Z' },
  }),
  // ---- E6: schedule, queue, standings, timeline, consistency and the offline outbox (allowed callers may meet 404/409/422)
  listCourtBlocks: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/court-blocks` }),
  getSchedule: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/schedule` }),
  publishSchedule: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/schedule/publish`, body: { scheduleVersion: 999 } }),
  clearSchedule: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/schedule?categoryId=no-category` }),
  updateMatchSchedule: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/schedule`, body: { lockedTime: true } }),
  unscheduleMatch: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/schedule` }),
  listTbdSchedule: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/tbd-schedule` }),
  createTbdScheduleEntry: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/tbd-schedule`, body: { categoryId: 'no-category', roundLabel: 'Final', startTime: '15:00', endTime: '15:30' } }),
  updateTbdScheduleEntry: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/tbd-schedule/no-entry`, body: { roundLabel: 'Final' } }),
  deleteTbdScheduleEntry: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/tbd-schedule/no-entry` }),
  markMatchReady: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/ready` }),
  announceMatch: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/announce` }),
  callCourtMatch: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}/call`, body: { matchId: 'no-match' } }),
  replaceCourtCall: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}/call`, body: { matchId: 'no-match' } }),
  undoCourtCall: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}/call?matchId=no-match` }),
  getCourtBoard: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/court-board` }),
  getTournamentVenueDay: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05` }),
  // Ledger commands: the matrix sends If-Match "1" against version 0, so an allowed caller gets 412 and nothing is written.
  bookCourtWindow: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/windows`, body: { courtId: f.courtId, startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T12:00:00.000Z' } }),
  releaseCourtWindow: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/windows/no-window` }),
  placeScheduleSlot: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/slots/${f.matchId}`, body: { courtId: f.courtId, startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T09:30:00.000Z' } }),
  removeScheduleSlot: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/slots/${f.matchId}` }),
  setScheduleLocks: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/locks`, body: { matchIds: [f.matchId], locked: true } }),
  previewVenueDaySchedule: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/preview`, body: { categoryIds: [f.categoryId], mode: 'sequential', startAt: '2026-12-05T09:00:00.000Z' } }),
  generateVenueDaySchedule: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/generate`, body: { categoryIds: [f.categoryId], mode: 'sequential', startAt: '2026-12-05T09:00:00.000Z' } }),
  publishCategorySchedule: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/publish`, body: { categoryId: f.categoryId } }),
  unpublishCategorySchedule: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-days/2026-12-05/schedule/unpublish`, body: { categoryId: f.categoryId } }),
  recordPlayerAttendance: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/players/no-player/attendance`, body: { disposition: 'present' } }),
  claimPlayerBib: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/players/no-player/bib`, body: {} }),
  changePlayerBib: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/players/no-player/bib`, body: { bib: 7 } }),
  releasePlayerBib: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/players/no-player/bib` }),
  delayMatch: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/delay`, body: { minutes: 5 } }),
  reorderQueue: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/queue`, body: { matchIds: ['no-match'] } }),
  resetQueue: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/queue/reset`, body: { mode: 'fifo', categoryId: 'no-category' } }),
  getCategoryStandings: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/standings` }),
  getLeaderboard: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/leaderboard` }),
  // League sessions (spec 05): the fixture tournament is not a league, so writes answer 409/404 once allowed.
  listLeagueSessions: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/league-sessions` }),
  createLeagueSession: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/league-sessions`, body: { name: 'Week 1', day: '2026-12-05', startAt: '2026-12-05T18:00:00Z', endAt: '2026-12-05T21:00:00Z' } }),
  getLeagueSession: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/league-sessions/no-session` }),
  lockLeagueLineup: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/league-sessions/no-session/lineup`, body: { personIds: ['p1'] } }),
  closeLeagueSession: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/league-sessions/no-session/close`, body: { expectedCounter: 0 } }),
  publishLeagueFixtures: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/league-sessions/no-session/fixtures`, body: {} }),
  unlockLeagueLineup: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/league-sessions/no-session/lineup` }),
  reopenLeagueSession: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/league-sessions/no-session/reopen`, body: { reason: 'fix' } }),
  getLeagueStandings: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/league-standings` }),
  listMatchEvents: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/matches/${f.matchId}/events` }),
  checkMatchConsistency: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/matches/consistency-check` }),
  submitScoreEvents: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/score-events`,
    body: { events: [{ eventId: uuid(), matchId: 'no-match', sequence: 1, type: 'start', occurredAt: '2026-12-05T10:00:00Z' }] },
  }),
  // ---- E7: public live tickets (flag off by default: 404 for every caller, never 401/403)
  createLiveTicket: async () => ({ method: 'POST', path: '/v1/public/tournaments/no-such-slug/live-tickets' }),
  // ---- Spec 01: entitlements (platform admins) and venue displays (revoke names a display that does not exist)
  setOrgEntitlements: async (f) => ({ method: 'PUT', path: `/v1/orgs/${f.orgId}/entitlements`, body: { liveScores: false } }),
  setTournamentEntitlements: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/entitlements`, body: { liveScores: null } }),
  listDisplays: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/displays` }),
  createDisplay: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/displays`, body: { label: 'Matrix board' } }),
  revokeDisplay: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/displays/no-display` }),
  // ---- Me: notifications (self-scoped; the ids do not exist)
  listMyNotifications: async () => ({ method: 'GET', path: '/v1/me/notifications' }),
  markNotificationRead: async () => ({ method: 'POST', path: '/v1/me/notifications/no-notification/read' }),
  markAllNotificationsRead: async () => ({ method: 'POST', path: '/v1/me/notifications/read-all' }),
  deleteNotification: async () => ({ method: 'DELETE', path: '/v1/me/notifications/no-notification' }),
  // ---- Me: mobile (self-scoped; no path ID belongs to anyone else)
  listMyMatches: async () => ({ method: 'GET', path: '/v1/me/matches?status=all' }),
  listMyLeagueSessions: async () => ({ method: 'GET', path: '/v1/me/league-sessions' }),
  putMyDevice: async () => ({ method: 'PUT', path: `/v1/me/devices/matrix-${uuid().slice(0, 8)}`, body: { platform: 'android', pushToken: 'matrix-token-0001' } }),
  deleteMyDevice: async () => ({ method: 'DELETE', path: '/v1/me/devices/no-device' }),
  getMyNotificationPreferences: async () => ({ method: 'GET', path: '/v1/me/notification-preferences' }),
  updateMyNotificationPreferences: async () => ({ method: 'PATCH', path: '/v1/me/notification-preferences', body: { types: { announcement: false } } }),
  // ---- Mobile app links (stateless codes; the public resolve answers 404 LINK_INVALID to everyone)
  createVenueCheckInCode: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/venue-check-in-codes`, body: {} }),
  createCourtScorerLink: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}/scorer-links`, body: {} }),
  resolveAppLink: async () => ({ method: 'POST', path: '/v1/public/app-link-resolutions', body: { code: 'cml1.bWF0cml4LW5vdC1hLWNvZGU.bWF0cml4LXNpZ25hdHVyZQ' } }),
  // ---- E5: tournament META commands (all on T; allowed callers may meet 404/409/412/422)
  deleteTournament: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}` }),
  updateTournamentSettings: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/settings`, body: { bufferMinutes: 3 } }),
  transitionTournamentState: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/state-transitions`, body: { to: 'COMPLETED' } }),
  updateTournamentBranding: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/branding`, body: { logoUploadId: null } }),
  addTournamentSponsor: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/sponsors`, body: { name: 'Matrix', logoUploadId: 'no-such-upload' } }),
  updateTournamentSponsor: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/sponsors/no-sponsor`, body: { name: 'Matrix' } }),
  removeTournamentSponsor: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/sponsors/no-sponsor` }),
  reorderTournamentSponsors: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/sponsors/order`, body: { sponsorIds: [] } }),
  // ---- E5: categories, courts, levels, seeds (destructive cases get their own category or court)
  updateCategory: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}`, body: { name: 'Matrix renamed' } }),
  deleteCategory: async (f, h) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/categories/${await createCategory(h, f.users.tournamentOwner, f.tournamentId)}` }),
  setCategoryCheckInWindow: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/check-in-window`, body: { open: true } }),
  setCategorySeeds: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/seeds`, body: { seeds: [{ registrationId: f.registrationIds[0], seed: 1 }] } }),
  getLevelConfig: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/level-config` }),
  listLevelAssignments: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/level-assignments` }),
  overrideLevelAssignment: async (f) => ({
    method: 'PUT',
    path: `/v1/tournaments/${f.tournamentId}/categories/${f.categoryId}/level-assignments/${f.registrationIds[0]}`,
    body: { levelId: 'no-level' },
  }),
  reorderCourts: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/courts/order`, body: { courtIds: ['no-court'] } }),
  updateCourt: async (f, h) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/courts/${await matrixCourt(f, h)}`, body: { name: 'Matrix renamed' } }),
  deleteCourt: async (f, h) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/courts/${await matrixCourt(f, h)}` }),
  setCourtMaintenance: async (f, h) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/courts/${await matrixCourt(f, h)}/maintenance`, body: { reason: 'matrix' } }),
  clearCourtMaintenance: async (f, h) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/courts/${await matrixCourt(f, h)}/maintenance` }),
  listCourtMatches: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/courts/${f.courtId}/matches` }),
  // ---- E5: players (global players are created fresh and linked to nobody, so `self` never holds)
  listTournamentPlayers: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/players` }),
  updateTournamentPlayer: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/players/no-player`, body: { firstName: 'Matrix' } }),
  deleteTournamentPlayer: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/players/no-player` }),
  createPlayerLinkCode: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/players/no-player/link-code` }),
  searchPlayers: async () => ({ method: 'GET', path: '/v1/players?q=matrix' }),
  findOrCreatePlayer: async () => ({ method: 'POST', path: '/v1/players', body: { firstName: 'Matrix', lastName: 'NoEmail' } }),
  getPlayer: async (f, h) => ({ method: 'GET', path: `/v1/players/${await globalPlayer(f, h)}` }),
  updatePlayer: async (f, h) => ({ method: 'PATCH', path: `/v1/players/${await globalPlayer(f, h)}`, body: { firstName: 'Matrix' } }),
  getPlayerContact: async (f, h) => ({ method: 'GET', path: `/v1/players/${await globalPlayer(f, h)}/contact` }),
  claimPlayerIdentity: async (f, h) => ({ method: 'POST', path: `/v1/players/${await globalPlayer(f, h)}/claim` }),
  getPlayerStats: async (f, h) => ({ method: 'GET', path: `/v1/players/${await globalPlayer(f, h)}/stats` }),
  getPlayerHistory: async (f, h) => ({ method: 'GET', path: `/v1/players/${await globalPlayer(f, h)}/history` }),
  healthCheck: async () => ({ method: 'GET', path: '/v1/public/health' }),
  searchPublicPlayers: async () => ({ method: 'GET', path: '/v1/public/players?q=matrix' }),
  getPublicPlayer: async (f, h) => ({ method: 'GET', path: `/v1/public/players/${await globalPlayer(f, h)}` }),
  // ---- E5: uploads (self = the creator; fixtures are created by a fresh user, never the calling persona)
  createUpload: async () => ({ method: 'POST', path: '/v1/uploads', body: { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 64 } }),
  completeUpload: async (_f, h) => ({ method: 'POST', path: `/v1/uploads/${await foreignUpload(h)}/complete` }),
  getUpload: async (_f, h) => ({ method: 'GET', path: `/v1/uploads/${await foreignUpload(h)}` }),
  // ---- E5: registrations and check-in (status actions target fresh registrations; `self` never holds)
  getRegistration: async (f, h) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}` }),
  updateRegistration: async (f, h) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}`, body: { paymentStatus: 'paid' } }),
  deleteRegistration: async (f, h) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}` }),
  approveRegistration: async (f, h) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}/approve` }),
  rejectRegistration: async (f, h) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}/reject`, body: { reason: 'matrix' } }),
  withdrawRegistration: async (f, h) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}/withdraw`, body: { reason: 'matrix' } }),
  reinstateRegistration: async (f, h) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}/reinstate` }),
  selfRegister: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/self-registrations`, body: { categoryId: f.categoryId } }),
  importRegistrations: async (f) => ({
    method: 'POST',
    path: `/v1/tournaments/${f.tournamentId}/registrations/imports`,
    body: { rows: [{ categoryName: 'no-such-category', firstName: 'Matrix', lastName: 'Import' }], dryRun: true },
  }),
  listMyRegistrations: async () => ({ method: 'GET', path: '/v1/me/registrations' }),
  getMyCheckIn: async (f) => ({ method: 'GET', path: `/v1/me/check-in?tournamentId=${f.tournamentId}` }),
  redeemPlayerCode: async () => ({ method: 'POST', path: '/v1/me/player-links', body: { code: 'ABCD-EFGH' } }),
  checkInRegistration: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/registrations/${f.registrationIds[1]}/check-in`, body: {} }),
  undoCheckIn: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/registrations/${f.registrationIds[1]}/check-in` }),
  markNoShow: async (f, h) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}/no-show` }),
  undoNoShow: async (f, h) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/registrations/${await matrixRegistration(f, h)}/no-show` }),
  searchSelfCheckInCandidates: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/kiosk/check-in-candidates?q=matrix` }),
  submitSelfCheckIn: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/kiosk/self-check-ins`, body: { registrationId: f.registrationIds[1], participants: ['player'] } }),
  // The registration's player is linked to no persona, so `self` never holds: 403 for everyone.
  selfCheckIn: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/registrations/${f.registrationIds[1]}/self-check-in`, body: { venueCode: 'cml1.bWF0cml4LW5vdC1hLWNvZGU.bWF0cml4LXNpZ25hdHVyZQ' } }),
  // ---- E5: operations (created by a fresh user; the platform route is self-scoped, the handler answers 404)
  getOperation: async (f, h) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/operations/${await foreignOperation(h, f.tournamentId)}` }),
  getPlatformOperation: async (_f, h) => ({ method: 'GET', path: `/v1/operations/${await foreignOperation(h)}` }),
  // ---- E5: organizations (all on the fixture org O; slugs are fresh per case)
  listOrganizations: async () => ({ method: 'GET', path: '/v1/orgs' }),
  createOrganization: async () => ({ method: 'POST', path: '/v1/orgs', body: { name: 'Matrix Org', slug: `matrix-org-${uuid().slice(0, 8).toLowerCase()}` } }),
  checkOrgSlug: async () => ({ method: 'GET', path: '/v1/orgs/slug-availability?slug=matrix-free' }),
  getOrganization: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}` }),
  updateOrganization: async (f) => ({ method: 'PATCH', path: `/v1/orgs/${f.orgId}`, body: { about: 'matrix' } }),
  changeOrgSlug: async (f) => ({ method: 'PUT', path: `/v1/orgs/${f.orgId}/slug`, body: { slug: `matrix-slug-${uuid().slice(0, 8).toLowerCase()}` } }),
  updateOrgBranding: async (f) => ({ method: 'PUT', path: `/v1/orgs/${f.orgId}/branding`, body: { logoUploadId: null } }),
  addOrgSponsor: async (f) => ({ method: 'POST', path: `/v1/orgs/${f.orgId}/sponsors`, body: { name: 'Matrix', logoUploadId: 'no-such-upload' } }),
  updateOrgSponsor: async (f) => ({ method: 'PATCH', path: `/v1/orgs/${f.orgId}/sponsors/no-sponsor`, body: { name: 'Matrix' } }),
  removeOrgSponsor: async (f) => ({ method: 'DELETE', path: `/v1/orgs/${f.orgId}/sponsors/no-sponsor` }),
  reorderOrgSponsors: async (f) => ({ method: 'PUT', path: `/v1/orgs/${f.orgId}/sponsors/order`, body: { sponsorIds: [] } }),
  suspendOrganization: async (f, h) => ({ method: 'PUT', path: `/v1/orgs/${await spareOrg(f, h)}/suspension`, body: { reason: 'matrix' } }),
  unsuspendOrganization: async (f, h) => ({ method: 'DELETE', path: `/v1/orgs/${await spareOrg(f, h)}/suspension` }),
  listOrgTournaments: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/tournaments` }),
  listVenues: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/venues` }),
  createVenue: async (f) => ({ method: 'POST', path: `/v1/orgs/${f.orgId}/venues`, body: { name: 'Matrix hall' } }),
  getVenue: async (f, h) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/venues/${(await matrixVenue(f, h)).venueId}` }),
  updateVenue: async (f, h) => ({ method: 'PATCH', path: `/v1/orgs/${f.orgId}/venues/${(await matrixVenue(f, h)).venueId}`, body: { name: 'Matrix renamed' } }),
  createVenueCourt: async (f, h) => ({ method: 'POST', path: `/v1/orgs/${f.orgId}/venues/${(await matrixVenue(f, h)).venueId}/courts`, body: { name: 'Matrix court 2', number: 2 } }),
  updateVenueCourt: async (f, h) => {
    const { venueId, courtId } = await matrixVenue(f, h);
    return { method: 'PATCH', path: `/v1/orgs/${f.orgId}/venues/${venueId}/courts/${courtId}`, body: { name: 'Matrix renamed' } };
  },
  // A list that misses the venue's court: an allowed caller gets 422 ORDER_MISMATCH and nothing is written.
  reorderVenueCourts: async (f, h) => ({ method: 'PUT', path: `/v1/orgs/${f.orgId}/venues/${(await matrixVenue(f, h)).venueId}/courts/order`, body: { courtIds: ['no-court'] } }),
  deleteVenueCourt: async (f, h) => {
    const { venueId, courtId } = await matrixVenue(f, h);
    return { method: 'DELETE', path: `/v1/orgs/${f.orgId}/venues/${venueId}/courts/${courtId}` };
  },
  getVenueDay: async (f, h) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/venues/${(await matrixVenue(f, h)).venueId}/days/2026-12-05` }),
  // Ledger version 0 against the matrix's If-Match "1": an allowed caller gets 412 and nothing is written.
  bookVenueWindow: async (f, h) => {
    const { venueId, courtId } = await matrixVenue(f, h);
    return { method: 'POST', path: `/v1/orgs/${f.orgId}/venues/${venueId}/days/2026-12-05/windows`, body: { courtId, startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T12:00:00.000Z', holder: { kind: 'external', name: 'Matrix club' } } };
  },
  releaseVenueWindow: async (f, h) => ({ method: 'DELETE', path: `/v1/orgs/${f.orgId}/venues/${(await matrixVenue(f, h)).venueId}/days/2026-12-05/windows/no-window` }),
  setTournamentVenue: async (f, h) => {
    // A tournament of its own with T's organizer (who must be refused), so moving it leaves T's venue and courts alone.
    const t = await h.tournament(f.users.orgAdmin, f.orgId);
    const owner = await h.addMember(f.users.orgAdmin, t.id, f.users.tournamentOwner, 'organizer');
    if (owner.status !== 201) throw new Error(`fixture venue tournament owner: ${owner.status}`);
    return { method: 'PUT', path: `/v1/tournaments/${t.id}/venue`, body: { venueId: (await matrixVenue(f, h)).venueId } };
  },
  listOrgPlayers: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/players` }),
  getOrgDashboard: async (f) => ({ method: 'GET', path: `/v1/orgs/${f.orgId}/dashboard` }),
  // ---- E5: merge requests (self-scoped list and create; the create body names one player twice, so every allowed
  // caller meets the handler's 422 rather than its own-identity rule)
  createMergeRequest: async (f, h) => {
    const p = await globalPlayer(f, h);
    return { method: 'POST', path: '/v1/merge-requests', body: { sourcePlayerId: p, targetPlayerId: p } };
  },
  listMergeRequests: async () => ({ method: 'GET', path: '/v1/merge-requests' }),
  getMergeRequest: async (f, h) => ({ method: 'GET', path: `/v1/merge-requests/${await foreignMergeRequest(f, h)}` }),
  approveMergeRequest: async (f, h) => ({ method: 'POST', path: `/v1/merge-requests/${await foreignMergeRequest(f, h)}/approve`, body: {} }),
  rejectMergeRequest: async (f, h) => ({ method: 'POST', path: `/v1/merge-requests/${await foreignMergeRequest(f, h)}/reject`, body: {} }),
  executeMerge: async (f, h) => ({ method: 'POST', path: `/v1/merge-requests/${await foreignMergeRequest(f, h)}/execute` }),
  // ---- E5: feeds, announcements, reports and the public snapshot trigger (all on T)
  listActivities: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/activities` }),
  listAuditLogs: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/audit-logs` }),
  listAlerts: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/alerts` }),
  createAlert: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/alerts`, body: { severity: 'info', category: 'system', title: 'Matrix' } }),
  updateAlert: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/alerts/no-alert`, body: { status: 'resolved' } }),
  listAnnouncements: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/announcements` }),
  createAnnouncement: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/announcements`, body: { text: 'Matrix', isActive: false } }),
  updateAnnouncement: async (f) => ({ method: 'PATCH', path: `/v1/tournaments/${f.tournamentId}/announcements/no-announcement`, body: { text: 'Matrix' } }),
  deleteAnnouncement: async (f) => ({ method: 'DELETE', path: `/v1/tournaments/${f.tournamentId}/announcements/no-announcement` }),
  reorderAnnouncements: async (f) => ({ method: 'PUT', path: `/v1/tournaments/${f.tournamentId}/announcements/order`, body: { announcementIds: [] } }),
  getTournamentSummary: async (f) => ({ method: 'GET', path: `/v1/tournaments/${f.tournamentId}/reports/summary` }),
  publishPublicSnapshot: async (f) => ({ method: 'POST', path: `/v1/tournaments/${f.tournamentId}/public-snapshot` }),
  // ---- E5: reviews and bug reports (platform-level; moderation and reading are admin only)
  submitReview: async () => ({ method: 'POST', path: '/v1/reviews', body: { rating: 4, quote: 'Matrix review text.', displayName: 'Matrix' } }),
  listReviews: async () => ({ method: 'GET', path: '/v1/reviews' }),
  moderateReview: async () => ({ method: 'PATCH', path: '/v1/reviews/no-review', body: { status: 'approved' } }),
  submitPublicReview: async () => ({ method: 'POST', path: '/v1/public/reviews', body: { rating: 4, quote: 'Matrix review text.', displayName: 'Matrix' } }),
  reportClientErrors: async () => ({ method: 'POST', path: '/v1/public/client-errors', body: { events: [{ level: 'error', message: 'Matrix client error', occurredAt: new Date().toISOString() }] } }),
  listPublicReviews: async () => ({ method: 'GET', path: '/v1/public/reviews' }),
  submitBugReport: async () => ({ method: 'POST', path: '/v1/bug-reports', body: { description: 'Matrix bug report text.' } }),
  listBugReports: async () => ({ method: 'GET', path: '/v1/bug-reports' }),
  getBugReport: async () => ({ method: 'GET', path: '/v1/bug-reports/no-bug-report' }),
  issueVolunteerSession: async (f) => ({
    method: 'POST',
    path: '/v1/public/volunteer-sessions',
    body: { tournamentId: f.tournamentId, role: 'scorekeeper', pin: PINS.scorekeeper },
  }),
};

const SELF_SCOPED = new Set(['GET /merge-requests', 'POST /merge-requests', 'GET /operations/{operationId}']);

const operations = OPERATIONS as Record<OperationId, OperationAuthz>;

const accepts = (op: OperationAuthz, scheme: 'cognitoJwt' | 'volunteerSession' | 'partnerKey'): boolean => op.security.some((schemes) => schemes.includes(scheme));

/** Expected decision from the generated table alone: 'allow', or the status of the denial (401 or 403). */
const expected = (operationId: OperationId, persona: PersonaName): 'allow' | 401 | 403 => {
  const op = operations[operationId];
  if (op.security.length === 0) return 'allow'; // public: credentials are ignored
  if (persona === 'anonymous' || persona === 'garbageToken') return 401;
  const volunteer = isVolunteerPersona(persona);
  if (isPartnerPersona(persona)) {
    // A partner key is refused (401) wherever the operation does not list the partnerKey scheme. Where it does, only
    // the partner terms count, and only for the key's own org: the fixture resources all belong to O.
    if (!accepts(op, 'partnerKey')) return 401;
    const partnerTerms = new Set<AuthzTerm>(PERSONA_TERMS[persona]);
    return op.authz.anyOf.some((term) => partnerTerms.has(term)) ? 'allow' : 403;
  }
  if (!accepts(op, volunteer ? 'volunteerSession' : 'cognitoJwt')) return 401;

  const terms = new Set<AuthzTerm>(PERSONA_TERMS[persona]);
  // Tournament and volunteer roles only count when the resource is the fixture tournament.
  if (!op.authz.resource?.startsWith('tournament:')) {
    for (const t of ['tournament:organizer', 'tournament:scorekeeper', 'tournament:checkin', 'volunteer:scorekeeper', 'volunteer:checkin', 'volunteer:kiosk'] as const) {
      terms.delete(t);
    }
  }
  // Without an org or tournament resource, org terms mean "that role in any org" (global players, merge requests):
  // the admins of the other orgs qualify too.
  const resourceKind = op.authz.resource?.split(':')[0] ?? null;
  if (resourceKind !== 'org' && resourceKind !== 'tournament' && (persona === 'otherOrgAdmin' || persona === 'otherTournamentOrganizer')) terms.add('org:admin');
  // Session-scoped routes take their scope from the token: every volunteer owns its session.
  if (volunteer && op.authz.resource === null && op.path.startsWith('/volunteer-sessions/')) terms.add(VOLUNTEER_PERSONAS[persona].own);
  // Kiosk sessions work only on /kiosk/* and their own session routes (SEC-08).
  if (persona === 'volunteerKiosk' && !op.path.includes('/kiosk/') && !op.path.startsWith('/volunteer-sessions/')) terms.delete('volunteer:kiosk');
  // `self` holds on /me routes for every signed-in persona, and on the self-scoped routes whose handler scopes the
  // result to the caller (SELF_SCOPED_ROUTES in middleware/authorize.ts); fixtures never target the caller elsewhere.
  if (!volunteer && (op.path === '/me' || op.path.startsWith('/me/') || SELF_SCOPED.has(`${op.method} ${op.path}`))) terms.add('self');
  return op.authz.anyOf.some((term) => terms.has(term)) ? 'allow' : 403;
};

let h: Harness;
let fixture: Fixture;

beforeAll(async () => {
  // Fixtures create many global players through findOrCreatePlayer and submit reviews and bug reports from one IP; the
  // limits themselves are covered in e5-players and e5-reviews-bugs.
  h = await startHarness({ rateLimitOverrides: { findOrCreatePlayer: null, submitPublicReview: null, reportClientErrors: null, submitReview: null, submitBugReport: null } });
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
  const ws = await workspace(h, users.tournamentOwner, t.id, 2);
  const bracket = await generate(h, users.tournamentOwner, ws);
  const courtId = await createCourt(h, users.tournamentOwner, t.id, 1);
  const partnerKeys: Fixture['partnerKeys'] = {
    partnerRead: (await h.partnerKey(users.orgAdmin, orgId, 'read')).token,
    partnerSync: (await h.partnerKey(users.orgAdmin, orgId, 'sync')).token,
    partnerManage: (await h.partnerKey(users.orgAdmin, orgId, 'manage')).token,
    otherPartner: (await h.partnerKey(users.otherTournamentOrganizer, otherOrg, 'manage')).token,
  };
  fixture = { tournamentId: t.id, otherTournamentId: t2.id, orgId, users, partnerKeys, categoryId: ws.categoryId, matchId: bracket.matches[0].id, courtId, registrationIds: ws.registrationIds };
});

afterAll(async () => {
  await h.close();
});

const tokenFor = async (persona: PersonaName, caseIndex: number): Promise<string | undefined> => {
  if (persona === 'anonymous') return undefined;
  if (persona === 'garbageToken') return 'cmv1~opaque~token';
  if (isPartnerPersona(persona)) return fixture.partnerKeys[persona];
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
          // Required command headers are sent on every case, so a denial is never masked by a 400 for a missing header.
          const headers: Record<string, string> = {};
          if (op.idempotency !== 'none') headers['idempotency-key'] = uuid();
          if (op.ifMatch !== 'none') headers['if-match'] = '"1"';
          const res = await h.call(request.method, request.path, { token, body: request.body, headers });
          // A partner key reaches handlers written for users: none may fail on the missing user (no 5xx).
          if (isPartnerPersona(persona)) expect(res.status, `${persona} ${operationId}: ${JSON.stringify(res.body)}`).toBeLessThan(500);
          if (decision === 'allow') expect([401, 403], `${persona} ${operationId}: ${JSON.stringify(res.body)}`).not.toContain(res.status);
          else expect(res.status, `${persona} ${operationId}: ${JSON.stringify(res.body)}`).toBe(decision);
        });
      }
    });
  }
});
